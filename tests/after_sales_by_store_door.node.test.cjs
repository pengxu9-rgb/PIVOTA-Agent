'use strict';

// WHO HANDLES A RETURN OR A REFUND, end to end over the real POST /mcp door and the strict invoke door: the store that
// sold the order (safety-kernel/src/protocol/afterSalesAnswer.cjs). Three things a partner sees:
//
//   tools/list            no request_after_sales: no order can be refunded or returned through Pivota
//   request_after_sales   still answered, once, not as retriable, in the same words whatever it names and whoever asks
//   get_order             `after_sales` on an order that is placed, with the store's domain when there is one; and one
//                         that finds nothing never says "let me get a new price"
//
// Real: both doors, api-key introspection (two partners), the strict kernel (in-memory stores), the tool surface, the
// executor and the purchase read client. Stubbed: the network edges (nock).
//
// THE BACKEND'S ANSWERS ARE RECORDED (tests/fixtures/backend_after_sales.backend.json, backend_get_order_unified.backend.json
// and, with the store's contact, backend_store_support.backend.json; see their `generated_from`). Where a test needs a
// state none of them recorded, it changes the named fields of a recorded body and says so.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const nock = require('nock');

const ORIGINAL_ENV = { ...process.env };
const BACKEND = 'http://backend.after-sales.test';
const INTROSPECT_BASE = 'https://auth.after-sales.test';
const INTROSPECT_PATH = '/agent/internal/auth/introspect';
const GATEWAY_KEY = 'gateway-service-key-after-sales';
const KEY_A = `ak_live_${'a'.repeat(64)}`;
const KEY_B = `ak_live_${'b'.repeat(64)}`;
const BUYER_ISS = 'https://buyer-idp.after-sales.test';
const BUYER_AUD = 'https://agent.after-sales.test/mcp';
const BUYER_KEY = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const BUYER_JWK = { ...BUYER_KEY.publicKey.export({ format: 'jwk' }), kid: 'buyer-after-sales-k1', alg: 'ES256' };
let BUYER_JWT = null;

const read = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const { completed: COMPLETED } = read('backend_after_sales.backend.json');
const { completed: WITH_SUPPORT } = read('backend_store_support.backend.json');
const { order_read: ORDER_READ, purchase_read: PURCHASE_READ, handoff_read: HANDOFF } = read('backend_get_order_unified.backend.json');
const ORDER_ID = ORDER_READ.order.body.order.order_id;
const clone = (v) => JSON.parse(JSON.stringify(v));

process.env.NODE_ENV = 'test';
process.env.AURORA_BFF_USE_MOCK = 'true';
process.env.AURORA_CHAT_RESPONSE_FORMAT = 'legacy';
process.env.AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED = 'false';
process.env.AGENT_CHECKOUT_STRICT = '1';
process.env.AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT = '1';
process.env.AGENT_CHECKOUT_HOSTED_LINK_ENABLED = '1';
process.env.AGENT_PURCHASE_ORDER_READ_ENABLED = '1';
process.env.PIVOTA_API_KEY = GATEWAY_KEY;
process.env.PIVOTA_API_BASE = BACKEND;
process.env.CONFIRMATION_SECRET = 'strict-confirmation-secret-0123456789';
process.env.PAYMENT_WEBHOOK_SECRET = 'strict-webhook-secret-0123456789';
process.env.AGENT_AUTH_INTROSPECT_URL = `${INTROSPECT_BASE}${INTROSPECT_PATH}`;
process.env.AGENT_AUTH_INTROSPECT_INTERNAL_KEY = 'internal_test_key';
process.env.AGENT_AUTH_INTROSPECT_TIMEOUT_MS = '1200';
process.env.INVOKE_AUTH_BYPASS_IN_TEST = '0';
process.env.IDENTITY_ISSUERS_JSON = JSON.stringify([{ iss: BUYER_ISS, aud: BUYER_AUD, jwks: { keys: [BUYER_JWK] }, algs: ['ES256'] }]);
for (const name of ['AGENPAZ_ORDER_TRACKING_ENABLED', 'UCP_STOREFRONT_HANDOFF_RECORD_ENABLED', 'PARTNER_IDENTITY_FORWARDING_ENABLED',
  'MCP_OAUTH_ENABLED', 'PUBLIC_READ_MCP_ENABLED', 'DATABASE_URL']) delete process.env[name];

const logger = require('../src/logger');
const lines = [];
const realInfo = logger.info.bind(logger);
logger.info = (obj, msg, ...rest) => {
  if (msg === 'mcp tools/call complete') lines.push(obj);
  return realInfo(obj, msg, ...rest);
};
const app = require('../src/server');
// One server, bound to 127.0.0.1: `supertest(app)` listens on every address, and on macOS another process holding
// 127.0.0.1 on the same port then answers in its place (gw#2657).
let server = null;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { SignJWT } = await import('jose');
  BUYER_JWT = await new SignJWT({ email: 'buyer-a@example.com', email_verified: true })
    .setProtectedHeader({ alg: 'ES256', kid: BUYER_JWK.kid })
    .setIssuer(BUYER_ISS).setAudience(BUYER_AUD).setSubject('buyer-a')
    .setIssuedAt().setExpirationTime('30m')
    .sign(BUYER_KEY.privateKey);
});
test.beforeEach(() => {
  nock.cleanAll();
  lines.length = 0;
  for (const [key, agentId] of [[KEY_A, 'agent_partner_a'], [KEY_B, 'agent_partner_b']]) {
    nock(INTROSPECT_BASE).persist().post(INTROSPECT_PATH, (b) => b && b.api_key === key)
      .reply(200, { valid: true, agent_id: agentId, is_active: true, auth_source: 'api_keys' });
  }
});
test.after(() => {
  server.close();
  server.closeAllConnections();
  nock.cleanAll();
  logger.info = realInfo;
  process.env = { ...ORIGINAL_ENV };
});

// ---- the doors ------------------------------------------------------------------------------------------------------

async function rpc(method, params, key = KEY_A, { session = 'acp_door_session', buyer = true } = {}) {
  const req = supertest(server).post('/mcp').set('X-Agent-API-Key', key).set('Accept', 'application/json, text/event-stream');
  if (buyer) req.set('X-Agent-User-JWT', BUYER_JWT);
  if (session) req.set('X-Test-Acp-Session-Id', session);
  const res = await req.send({ jsonrpc: '2.0', id: 1, method, params });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 400));
  return res.body.result;
}
async function tool(name, args, key, who) {
  const result = await rpc('tools/call', { name, arguments: args }, key, who);
  const raw = result.content[0].text;
  return { isError: result.isError === true, body: JSON.parse(raw), raw };
}
let seq = 0;
const nextKey = () => `idem_after_sales_${seq += 1}`;
const afterSales = (orderId, action, { key, ...who } = {}) =>
  tool('request_after_sales', { idempotency_key: nextKey(), status: { order_id: orderId, requested_action: action, reason: 'arrived damaged' } }, key, who);
const AS_BUYER = { 'X-Agent-API-Key': KEY_A, 'X-Agent-User-JWT': BUYER_JWT, 'X-Test-Acp-Session-Id': 'acp_door_session' };
const invokeAfterSales = (orderId, action, headers = AS_BUYER) => supertest(server).post('/agent/shop/v1/invoke').set(headers)
  .send({ operation: 'request_after_sales', payload: { idempotency_key: nextKey(), status: { order_id: orderId, requested_action: action } } });

/** Every backend request, answered by `answer(method, path)` -> { status, body }. */
function backend(answer) {
  const seen = [];
  const respond = (method) => function reply(uri) {
    seen.push({ method, path: uri, key: this.req.headers['x-api-key'] });
    const { status, body } = answer(method, uri);
    return [status, body];
  };
  nock(BACKEND).persist().get(/.*/).reply(respond('GET')).post(/.*/).reply(respond('POST'));
  return seen;
}

const ADDRESS = { name: 'Buyer A', address_line1: '1 Example St', city: 'Example City', postal_code: '00000', country: 'US' };
/** An order this gateway's kernel placed for partner A's buyer, as a partner places one. */
async function placeOrder() {
  seq += 1;
  const quoteId = `q_after_sales_${seq}`;
  const scope = nock(BACKEND);
  scope.post('/agent/v2/quotes/preview').reply(200, { quote: {
    quote_id: quoteId, expires_at: '2030-12-31T00:00:00Z', currency: 'USD',
    price_breakdown: { subtotal: '29.00', discount_total: '0.00', total: '29.00', currency: 'USD' },
    shipping_breakdown: { shipping_fee: '0.00', delivery_options: [] }, tax_breakdown: { tax: '0.00' },
    line_items: [{ product_id: 'p_1', variant_id: 'v_1', quantity: 1 }],
  } });
  scope.post('/agent/v2/orders').reply(200, { status: 'success', order: { order_id: ORDER_ID, quote_id: quoteId, amounts: { total: '29.00', currency: 'USD' } } });
  scope.post('/agent/v2/payments/checkout-sessions').reply(200, { status: 'success', checkout_session: {
    checkout_session_id: `ci_after_sales_${seq}`, order_id: ORDER_ID, state: 'created',
    hosted_url: 'https://checkout.example.com/order?checkout_token=placeholder', provider: 'pivota_hosted_checkout' } });
  const session = await tool('create_checkout_session', { idempotency_key: nextKey(),
    quote: { merchant_id: 'm_shop_a', customer_email: 'buyer@example.com', items: [{ product_id: 'p_1', variant_id: 'v_1', quantity: 1 }], shipping_address: ADDRESS } });
  assert.equal(session.isError, false, session.raw);
  const link = await tool('create_payment_link', { idempotency_key: nextKey(), session_id: session.body.session_id,
    customer_email: 'buyer@example.com', shipping_address: ADDRESS });
  assert.equal(link.body.order_id, ORDER_ID, link.raw);
}

const answers = () => require('../safety-kernel/src/protocol/afterSalesAnswer.cjs');
const said = (code, reason) => ({ error: { code, message: answers().ANSWERS[reason].message, retriable: false,
  detail: { reason }, recovery: answers().ANSWERS[reason].recovery } });
const byStore = () => said('OPERATION_NOT_ALLOWED', 'after_sales_handled_by_store');
const notFound = () => said('QUOTE_NOT_FOUND', 'order_not_found');
const PROVIDER = /reap|prava|evonet|rail_managed|"rail/i;

// ---- tools/list -----------------------------------------------------------------------------------------------------

test('tools/list: request_after_sales is not offered, and get_order says who handles a return', async () => {
  const { tools } = await rpc('tools/list', {});
  const names = tools.map((t) => t.name);
  assert.equal(names.includes('request_after_sales'), false);
  assert.equal(JSON.stringify(tools).includes('request_after_sales'), false, 'nor named by any other tool');
  assert.ok(names.includes('get_order') && names.includes('cancel_checkout_session'), 'the rest of the list stands');
  assert.match(tools.find((t) => t.name === 'get_order').description, /return, refund, exchange.*after_sales says the store that sold it handles these/);
});

// ---- a leftover request_after_sales ------------------------------------------------------------------------------------

test('one answer, with nothing read or sent: whatever is named, whoever asks, from any session', async () => {
  await placeOrder();
  const seen = backend(() => { throw new Error('the backend must not be asked'); });
  const { purchase_id: pp, rail_purchase_id: rp } = PURCHASE_READ;
  for (const id of [ORDER_ID, pp, rp, `ap_${'0'.repeat(24)}`, HANDOFF.escalation_id, 'ORD_NEVER_PLACED']) {
    for (const action of ['refund', 'return', 'exchange', 'support', 'cancel']) {
      const res = await afterSales(id, action);
      assert.equal(res.isError, true);
      assert.deepEqual(res.body, byStore(), `${id.slice(0, 4)} ${action}`);
    }
    // The same buyer in a later conversation, another partner, and a caller with no buyer: the answer never tells one
    // whether the order exists, or that it is someone else's.
    for (const who of [{ session: 'acp_a_later_session' }, { key: KEY_B }, { key: KEY_B, buyer: false, session: null }]) {
      assert.deepEqual((await afterSales(id, 'refund', who)).body, byStore(), `${id.slice(0, 4)} ${JSON.stringify(who)}`);
    }
  }
  assert.deepEqual(seen, []);
});

test('no argument and no key can be corrected into a request that works, so none is asked for', async () => {
  const status = { order_id: ORDER_ID, requested_action: 'refund' };
  const calls = {
    'no arguments': {}, 'no key': { status }, 'a short key': { idempotency_key: 'k1', status }, 'flat arguments': { order_id: ORDER_ID, action: 'refund' },
    'an amount': { idempotency_key: nextKey(), status: { ...status, amount: 9999 } }, 'no action': { idempotency_key: nextKey(), status: { order_id: ORDER_ID } },
  };
  for (const [label, args] of Object.entries(calls)) assert.deepEqual((await tool('request_after_sales', args)).body, byStore(), label);
});

test('the strict invoke door gives the same words, and sends nothing', async () => {
  await placeOrder();
  const seen = backend(() => { throw new Error('the backend must not be asked'); });
  const { error } = byStore();
  for (const [id, action] of [[ORDER_ID, 'refund'], [ORDER_ID, undefined], ['ORD_NEVER_PLACED', 'return'], [PURCHASE_READ.purchase_id, 'refund']]) {
    const res = await invokeAfterSales(id, action);
    assert.equal(res.status, 405, JSON.stringify(res.body));
    // This door's own flat body, around the same five members.
    assert.deepEqual(res.body, { status: 'failure', error: error.code, ...error }, `${id} ${action}`);
  }
  // No buyer is asked to sign in only to be refused. A caller with no key still learns nothing.
  const noBuyer = await invokeAfterSales(ORDER_ID, 'refund', { 'X-Agent-API-Key': KEY_A });
  assert.deepEqual([noBuyer.status, noBuyer.body], [405, { status: 'failure', error: error.code, ...error }]);
  const noKey = await invokeAfterSales(ORDER_ID, 'refund', {});
  assert.equal(noKey.status, 401);
  assert.doesNotMatch(JSON.stringify(noKey.body), /after_sales|handled by the store/);
  assert.deepEqual(seen, []);
});

test('a leftover call is still counted under its own name, with what refused it', async () => {
  await afterSales(PURCHASE_READ.purchase_id, 'refund');
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].tool, lines[0].error_code, lines[0].error_reason], ['request_after_sales', 'OPERATION_NOT_ALLOWED', 'after_sales_handled_by_store']);
});

test('and one refused before it is dispatched keeps its name too, though no list carries it any more', async () => {
  await rpc('tools/list', {}); // the surface is built, as on a running gateway
  lines.length = 0;
  for (const name of ['request_after_sales', 'no_such_tool']) {
    const res = await supertest(server).post('/mcp').set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });
    assert.equal(res.status, 401, JSON.stringify(res.body).slice(0, 200));
  }
  assert.deepEqual(lines.map((l) => l.tool), ['request_after_sales', 'other']);
});

// ---- get_order -----------------------------------------------------------------------------------------------------------

for (const [route, tracking] of [['a2a', false], ['a2a', true], ['reap', false], ['reap', true]]) {
  test(`get_order: a completed purchase (${route}, order tracking ${tracking ? 'on' : 'off'}) names the store that handles returns`, async () => {
    if (tracking) process.env.AGENPAZ_ORDER_TRACKING_ENABLED = '1';
    try {
      const recorded = COMPLETED[tracking ? `${route}_tracking` : route];
      backend(() => recorded);
      const res = await tool('get_order', { order_id: recorded.body.purchase_id });
      assert.equal(res.isError, false, res.raw);
      assert.equal(res.body.status, 'completed');
      const { after_sales: said } = res.body;
      assert.deepEqual([said.handled_by, said.store_domain], ['store', recorded.body.detail.merchant_domain]);
      assert.deepEqual(Object.keys(said).sort(), ['handled_by', 'message', 'store_domain']);
      assert.match(said.message, /handled by the store that sold it, not by Pivota.*order confirmation email/);
      assert.doesNotMatch(said.message, /https?:|www\./);
      assert.doesNotMatch(res.raw, PROVIDER);
    } finally {
      delete process.env.AGENPAZ_ORDER_TRACKING_ENABLED;
    }
  });
}

test('start_purchase: a replay of a completed purchase never carries after_sales; the same body read by get_order does', async () => {
  const { partnerPurchaseAnswer } = await import('../mcp-server/src/commerceToolSurface.js');
  for (const { body } of Object.values(COMPLETED)) {
    const answer = () => ({ ...clone(body), order_id: body.purchase_id, status: body.state });
    assert.equal(Object.hasOwn(partnerPurchaseAnswer(answer()), 'after_sales'), false);
    assert.equal(partnerPurchaseAnswer(answer(), { orderRead: true }).after_sales.handled_by, 'store');
  }
});

// Each recorded answer, asked with the gateway's switch off, then on. What was saved in the backend is in its name.
for (const [name, recorded] of Object.entries(WITH_SUPPORT)) {
  test(`get_order: the store's support contact on a completed purchase (${name}), only while its switch is on`, async () => {
    if (name.includes('_tracking')) process.env.AGENPAZ_ORDER_TRACKING_ENABLED = '1';
    try {
      const { store_support: support, ...unsupported } = recorded.body;
      assert.equal(support === undefined, name.endsWith('.none'));
      let now = { ...recorded, body: unsupported };
      backend(() => now);
      const ask = () => tool('get_order', { order_id: recorded.body.purchase_id });
      const before = await ask();
      assert.equal(before.body.after_sales.store_domain, 'merchant.example', before.raw);
      now = recorded;
      for (const off of [undefined, '0', 'true']) {
        if (off === undefined) delete process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED; else process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED = off;
        assert.equal((await ask()).raw, before.raw, `off (${off}): not one byte differs`);
      }
      process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED = '1';
      const on = await ask();
      // Everything the backend sent is given, as it was sent.
      assert.deepEqual(on.body.after_sales.contact, support);
      assert.deepEqual(on.body.after_sales, answers().storeAfterSales('merchant.example', support, true));
      assert.doesNotMatch(on.raw, /store_support/);
      assert.doesNotMatch(on.raw, PROVIDER);
      const { after_sales: _on, ...rest } = on.body;
      const { after_sales: _before, ...restBefore } = before.body;
      assert.deepEqual(rest, restBefore, 'nothing else in the answer moves');
      if (!support) assert.match(on.body.after_sales.message, /call get_order for this order again/);
    } finally {
      delete process.env.AGENPAZ_ORDER_TRACKING_ENABLED;
      delete process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED;
    }
  });
}

test('a store contact never leaves on any other purchase answer, whatever the backend sends', async () => {
  const { partnerPurchaseAnswer } = await import('../mcp-server/src/commerceToolSurface.js');
  process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED = '1';
  try {
    const answer = (over = {}) => ({ ...clone(WITH_SUPPORT['a2a.both'].body), order_id: WITH_SUPPORT['a2a.both'].body.purchase_id, status: 'completed', ...over });
    const cases = { 'start_purchase replay': [answer()], 'a held read': [answer({ reconciliation_required: true })], 'held, read by get_order': [answer({ reconciliation_required: true }), { orderRead: true }],
      'under way': [answer({ state: 'placing', status: 'placing' }), { orderRead: true }], failed: [answer({ state: 'failed', status: 'failed' }), { orderRead: true }] };
    for (const [label, args] of Object.entries(cases)) assert.doesNotMatch(JSON.stringify(partnerPurchaseAnswer(...args)), /store_support|help@merchant|contact-information/, label);
  } finally {
    delete process.env.AGENT_STORE_SUPPORT_CONTACT_ENABLED;
  }
});

test('get_order: no after_sales while a purchase is under way, failed, or still being checked', async () => {
  const underWay = PURCHASE_READ.owner_by_pp;
  const changed = (over, detail = {}) => {
    const c = clone(COMPLETED.a2a);
    Object.assign(c.body, over);
    Object.assign(c.body.detail, detail);
    return c;
  };
  // The recorded in-flight purchase, then the recorded completed one with only the named fields changed.
  const cases = {
    'under way': underWay,
    failed: changed({ state: 'failed', rail_state: 'failed' }, { state: 'failed' }),
    'completed, outcome still checked': changed({ reconciliation_required: true, retry_allowed: false }),
    'completed, checked in detail only': changed({}, { reconciliation_required: true }),
    'completed, not to be retried': changed({ retry_allowed: false }),
    'completed, a step left for the buyer': changed({ next_action: { type: 'redirect', url: 'https://pay.example.com/step' } }),
  };
  for (const [label, recorded] of Object.entries(cases)) {
    nock.cleanAll();
    nock(INTROSPECT_BASE).persist().post(INTROSPECT_PATH).reply(200, { valid: true, agent_id: 'agent_partner_a', is_active: true, auth_source: 'api_keys' });
    backend(() => recorded);
    const res = await tool('get_order', { order_id: recorded.body.purchase_id });
    assert.equal(res.isError, false, res.raw);
    assert.equal(Object.hasOwn(res.body, 'after_sales'), false, label);
  }
});

test('get_order: an order the kernel placed says it once it is paid, without a store domain it does not hold', async () => {
  await placeOrder();
  const paid = { order: clone(ORDER_READ.order), tracking: clone(ORDER_READ.tracking) };
  // The recorded order is unpaid; the paid one changes only the state the backend derives from a payment.
  let now = ORDER_READ;
  backend((_method, uri) => (uri.endsWith('/tracking') ? now.tracking : now.order));
  const unpaid = await tool('get_order', { order_id: ORDER_ID });
  assert.equal(unpaid.isError, false, unpaid.raw);
  assert.equal(Object.hasOwn(unpaid.body, 'after_sales'), false, 'nothing to return yet');
  paid.order.body.order.state = 'confirmed';
  paid.order.body.order.payment_status = 'paid';
  paid.tracking.body.tracking.payment_status = 'paid';
  now = paid;
  const res = await tool('get_order', { order_id: ORDER_ID });
  assert.equal(res.body.status, 'confirmed', res.raw);
  assert.deepEqual(res.body.after_sales, answers().storeAfterSales());
  assert.deepEqual(Object.keys(res.body.after_sales).sort(), ['handled_by', 'message']);
  // Everything else is the order as it was read.
  const { after_sales: _said, ...rest } = res.body;
  assert.deepEqual(Object.keys(rest).sort(), Object.keys(unpaid.body).sort());
});

test('get_order: each paid state and payment word the backend uses carries it, and no unpaid one does', async () => {
  await placeOrder();
  let now = null;
  backend((_method, uri) => (uri.endsWith('/tracking') ? now.tracking : now.order));
  const has = async (state, payment) => {
    now = { order: clone(ORDER_READ.order), tracking: clone(ORDER_READ.tracking) };
    now.order.body.order.state = state;
    now.order.body.order.payment_status = payment;
    now.tracking.body.tracking.payment_status = payment;
    const res = await tool('get_order', { order_id: ORDER_ID });
    assert.equal(res.isError, false, res.raw);
    return Object.hasOwn(res.body, 'after_sales');
  };
  for (const state of ['merchant_confirming', 'confirmed', 'partially_fulfilled', 'fulfilled', 'refund_pending', 'refunded']) assert.equal(await has(state, 'unknown'), true, state);
  for (const payment of ['paid', 'completed', 'succeeded', 'refunded', 'partially_refunded']) assert.equal(await has('canceled', payment), true, payment);
  for (const [state, payment] of [['canceled', 'pending'], ['draft', 'unpaid'], ['payment_failed', 'failed'], ['canceled', 'authorized'], ['canceled', 'processing'], ['canceled', 'requires_action']]) assert.equal(await has(state, payment), false, `${state} ${payment}`);
});

test('get_order: a storefront hand-off names the store once its order was observed there, and not before', async () => {
  // The recorded hand-off through the executor's own mapper and the real surface; the observed one changes the two
  // fields the backend sets when it matches an order. (That door's lane: tests/get_order_unified_door.node.test.cjs.)
  const { storefrontHandoffOrder } = await import('../safety-kernel/src/protocol/canonicalExecutor.js');
  const { createCommerceToolSurface } = await import('../mcp-server/src/commerceToolSurface.js');
  const readAs = async (over) => {
    const handoff = { ...HANDOFF.owner.body, ...over };
    const surface = createCommerceToolSurface({ execute: async () => storefrontHandoffOrder(HANDOFF.escalation_id, { kind: 'accepted', handoff }) }, { cache: false });
    return surface.callTool('get_order', { order_id: HANDOFF.escalation_id }, { user_ref: 'user_1', acp_session_id: 'sess_1' });
  };
  for (const status of ['handed_off', 'buyer_followed_link']) assert.equal(Object.hasOwn(await readAs({ status }), 'after_sales'), false, status);
  const observed = await readAs({ status: 'seller_order_observed', seller_order_observed_at: '2026-11-10 04:00:00' });
  assert.deepEqual(observed.after_sales, answers().storeAfterSales(HANDOFF.owner.body.seller_host));
  assert.equal(observed.after_sales.store_domain, HANDOFF.owner.body.seller_host);
});

test('get_order: an order it cannot show says so in one set of words, and never offers a new price', async () => {
  await placeOrder();
  const seen = backend(() => ({ status: 404, body: { detail: { error: 'purchase_not_found' } } }));
  // An id nobody holds, a hand-off with its record switched off, this buyer's own order from a later conversation, and
  // another partner asking for it: one answer, so none of them learns which it was.
  for (const [id, key, who] of [['ORD_NEVER_PLACED'], [HANDOFF.escalation_id], [ORDER_ID, KEY_A, { session: 'acp_a_later_session' }], [ORDER_ID, KEY_B], [PURCHASE_READ.purchase_id]]) {
    const res = await tool('get_order', { order_id: id }, key, who);
    assert.deepEqual(res.body, notFound(), `${id.slice(0, 4)} ${JSON.stringify(who || key)}`);
    assert.doesNotMatch(res.raw, /quote is no longer|new price/i);
  }
  assert.deepEqual(seen.map((r) => r.path.includes(PURCHASE_READ.purchase_id)), [true], 'only the purchase has a reader to ask');
});
