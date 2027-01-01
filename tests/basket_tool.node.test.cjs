'use strict';
// create_basket (ADR-035 D7) through the full native surface and the REAL create client: only the backend's HTTP
// answer is a stub. No network.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { KIND, verifyBasketToken } = require('../src/basket/token');
const { verifySelectionToken } = require('../src/selection/token');

const ORIGIN = 'https://buyer.example';
const SECRET = 'selection-link-secret-for-tests-0123456789';
const flags = {
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1',
  AGENT_PURCHASE_LINK_ENABLED: '1', AGENPAS_ENABLED: '1', AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_RAILS: 'a2a', AGENPAS_PUBLIC_BASE_URL: ORIGIN,
  AGENPAS_LINK_SECRET: 'local-purchase-link-test-secret-123456789',
  AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(32), AGENPAS_INTERNAL_CONSENT_KEY: 'w'.repeat(32),
  AGENPAS_HOSTED_HOSTS: 'pay.example', AGENPAS_LEGAL_HOSTS: 'legal.example',
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: SECRET, AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40),
  AGENT_PRODUCT_BASKET_ENABLED: '1',
};
const USER = 'usr_fixtureBuyerRef01';
const session = { user_ref: USER, acp_session_id: 'session_a', agent_id: 'partner_a' };
const auth = { 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'test-buyer' };
const baseUrl = 'https://backend.example';
const BSK = 'bsk_' + 'e'.repeat(24);
const TEE = 'https://goods.example/products/pocket-tee';
const TINT = 'https://shop.example/products/lip-tint';
const BALM = 'https://shop.example/products/lip-balm';
const args = {
  client_reference: 'msg-0001', market_country: 'US',
  items: [{ product_url: TEE + '?utm_source=chat', variant_id: '101' }, { product_url: TINT },
    { product_url: 'https://shop.example/collections/lips/products/lip-balm', quantity: 2 }],
};
const NOW_S = Math.floor(Date.now() / 1000);
const basket = (over = {}) => ({
  basket_id: BSK, status: 'awaiting_buyer', phase: 'choosing', version: 1, expires_at: NOW_S + 86400,
  stores: [{ store_no: 1, merchant_domain: 'goods.example', state: 'pending', reason: null, purchase_id: null },
    { store_no: 2, merchant_domain: 'shop.example', state: 'pending', reason: null, purchase_id: null }],
  lines: [
    { line_no: 1, store_no: 1, merchant_domain: 'goods.example', product_url: TEE, suggested_variant_id: '101', quantity: 1 },
    { line_no: 2, store_no: 2, merchant_domain: 'shop.example', product_url: TINT, suggested_variant_id: null, quantity: 1 },
    { line_no: 3, store_no: 2, merchant_domain: 'shop.example', product_url: BALM, suggested_variant_id: null, quantity: 2 },
  ],
  ...over,
});

async function fixture(t, { answer = [201, basket()] } = {}) {
  const old = { ...process.env };
  Object.assign(process.env, flags);
  t.after(() => {
    for (const k of Object.keys(flags)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  });
  const m = await import('../mcp-server/src/commerceToolSurface.js');
  const state = { calls: [], answer };
  const deps = {
    authHeaders: () => auth, baseUrl, logger: { warn() {}, info() {} },
    fetchImpl: async (url, request) => {
      state.calls.push({ url, ...request, body: request.body && JSON.parse(request.body) });
      const [status, body] = state.answer;
      return { status, text: async () => JSON.stringify(body) };
    },
  };
  const surface = m.createCommerceToolSurface({ async execute() { throw new Error('unexpected operation'); } }, {
    cache: false, orchestratedPurchase: {
      createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps),
      agenpasLink: createAgenpasLinkMinter(), doorReader: { async readVariant() {} },
    },
  });
  async function error(a, ctx = session) {
    try { await surface.callTool('create_basket', a, ctx); } catch (e) { return JSON.parse(m.toToolError(e).content[0].text).error; }
    assert.fail('expected refusal');
  }
  return { m, state, surface, error, call: (a, ctx = session) => surface.callTool('create_basket', a, ctx) };
}

test('listed on the native door only while the basket dial, the picker and the product-link lane are all on', async t => {
  const { surface, m } = await fixture(t);
  const listed = () => surface.tools.some(tool => tool.name === 'create_basket');
  assert.equal(listed(), true);
  assert.equal(m.ucpDialectSurface(surface).tools.some(o => o.name === 'create_basket'), false);
  for (const [k, v] of [['AGENT_PRODUCT_BASKET_ENABLED', '0'], ['AGENT_PRODUCT_SELECTION_ENABLED', '0'],
    ['AGENT_SELECTION_LINK_SECRET', flags.AGENPAS_LINK_SECRET], ['AGENT_PURCHASE_LINK_ENABLED', '0']]) {
    process.env[k] = v;
    assert.equal(listed(), false, k);
    await assert.rejects(surface.callTool('create_basket', args, session), { name: 'UnknownToolError' }, k);
    process.env[k] = flags[k];
  }
});

test('sends canonical lines with the buyer ref and answers each store, each line and a basket link', async t => {
  const { state, call } = await fixture(t);
  const out = await call({ ...args, opens_in_app: true });
  assert.equal(state.calls.length, 1);
  const sent = state.calls[0];
  assert.equal(sent.url, `${baseUrl}/agent/v2/commerce/baskets`);
  assert.deepEqual(sent.body, {
    market_country: 'US', client_reference: 'msg-0001', gateway_user_ref: USER,
    items: [
      { product_url: TEE, merchant_domain: 'goods.example', quantity: 1, suggested_variant_id: '101' },
      { product_url: TINT, merchant_domain: 'shop.example', quantity: 1 },
      { product_url: BALM, merchant_domain: 'shop.example', quantity: 2 },
    ],
  });
  assert.equal(out.status, 'awaiting_buyer');
  assert.equal(out.basket_id, BSK);
  assert.deepEqual(out.stores.map(s => [s.store_no, s.merchant_domain, s.state]), [[1, 'goods.example', 'pending'], [2, 'shop.example', 'pending']]);
  assert.deepEqual(out.lines.map(l => [l.line_no, l.store_no, l.quantity]), [[1, 1, 1], [2, 2, 1], [3, 2, 2]]);
  const url = new URL(out.buyer_url);
  assert.equal(url.origin, ORIGIN);
  assert.equal(url.pathname, `/agenpaz/b/${BSK}`);
  assert.equal(url.search, '?in_app=1');
  const token = url.hash.replace(/^#b=/, '');
  const verified = verifyBasketToken(token, { kind: KIND.launch, basketId: BSK, aud: ORIGIN, secret: SECRET });
  assert.equal(verified.ok, true);
  assert.deepEqual([verified.claims.agentId, verified.claims.userRef], ['partner_a', USER]);
  assert.ok(out.link_expires_at <= out.basket_expires_at);
  assert.equal(verifySelectionToken(token, { kind: 'l', selectionId: 'sel_' + 'e'.repeat(24), aud: ORIGIN, secret: SECRET }).ok, false,
    'a basket token never verifies as a selection token');
  assert.ok(!JSON.stringify(out).includes('agenpas/'), 'buyers see agenpaz');
});

test('a skipped store keeps its reason, a placed store its purchase id; placing, finished and closed get no link', async t => {
  const { state, call } = await fixture(t);
  const stores = [{ store_no: 1, merchant_domain: 'goods.example', state: 'placed', reason: null, purchase_id: 'pp_0123abcd' },
    { store_no: 2, merchant_domain: 'shop.example', state: 'skipped', reason: 'merchant_not_purchasable', purchase_id: null }];
  state.answer = [200, basket({ status: 'placing', phase: 'placing', stores })];
  const out = await call(args);
  assert.deepEqual(out.stores, [{ store_no: 1, merchant_domain: 'goods.example', state: 'placed', purchase_id: 'pp_0123abcd' },
    { store_no: 2, merchant_domain: 'shop.example', state: 'skipped', reason: 'merchant_not_purchasable' }]);
  assert.equal(out.buyer_url, undefined, 'no fresh link to a basket whose stores may be charging');
  assert.equal(out.link_expires_at, undefined);
  for (const status of ['finished', 'closed']) {
    state.answer = [200, basket({ status, stores })];
    assert.equal((await call(args)).buyer_url, undefined, status);
  }
});

test('items are refused by name, with the line, before the backend is called', async t => {
  const { state, error } = await fixture(t);
  const cases = [
    [{ items: [{ product_url: 'https://shop.example/pages/about' }] }, 'unsupported_url', 1],
    [{ items: [{ product_url: TINT }, { product_url: TINT + '?utm_medium=x' }] }, 'duplicate_item', 2],
    [{ items: [1, 2, 3, 4, 5, 6].map(i => ({ product_url: `https://s${i}.example/products/p` })) }, 'too_many_stores', 6],
  ];
  for (const [over, reason, line] of cases) {
    const e = await error({ ...args, ...over });
    assert.deepEqual([e.detail.reason, e.detail.line], [reason, line], reason);
  }
  assert.equal(state.calls.length, 0);
});

test('www.<store> and <store> count as one store', async t => {
  const { state, call } = await fixture(t);
  const items = [...[1, 2, 3, 4, 5].map(i => ({ product_url: `https://s${i}.example/products/p` })),
    { product_url: 'https://www.s1.example/products/q' }];
  await assert.rejects(call({ ...args, items }), { name: 'PivotaCommerceError' }, 'the stub answers other lines');
  assert.equal(state.calls.length, 1, 'six lines from five stores reach the backend');
});

test('backend refusals: a reused reference and a bad body are thrown, a store refusal answers not_eligible', async t => {
  const { state, error, call } = await fixture(t);
  state.answer = [409, { error: 'idempotency_conflict' }];
  assert.equal((await error(args)).detail.reason, 'client_reference_used_for_other_items');
  state.answer = [409, { error: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' }];
  const goLive = await error(args);
  assert.deepEqual(goLive.detail, { reason: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' });
  assert.match(goLive.message, /developer\.pivota\.cc\/go-live/);
  assert.match(goLive.recovery, /developer\.pivota\.cc\/go-live/);
  state.answer = [400, { error: 'invalid_request' }];
  assert.equal((await error(args)).detail.reason, 'invalid_request');
  state.answer = [401, { error: 'unauthorized' }];
  assert.equal((await error(args)).detail.reason, 'caller_credentials_rejected');
  state.answer = [403, { error: 'merchant_not_eligible' }];
  assert.deepEqual(await call(args), { status: 'not_eligible', reason: 'merchant_not_eligible', retryable: false });
  state.answer = [404, { error: 'not_available' }];
  assert.deepEqual(await call(args), { status: 'not_eligible', reason: 'not_available', retryable: false });
});

test('an answer that does not match what was sent is an outage, never a link', async t => {
  const { state, call } = await fixture(t);
  const wrong = [
    basket({ basket_id: 'sel_' + 'e'.repeat(24) }),
    basket({ status: 'approved' }),
    basket({ lines: basket().lines.slice(0, 2) }),
    basket({ lines: basket().lines.map((l, i) => (i === 2 ? { ...l, quantity: 3 } : l)) }),
    basket({ lines: basket().lines.map((l, i) => (i === 0 ? { ...l, product_url: TINT } : l)) }),
    basket({ lines: basket().lines.map((l, i) => (i === 0 ? { ...l, store_no: 4 } : l)) }),
    basket({ stores: [] }),
    basket({ stores: basket().stores.map(s => ({ ...s, state: 'charged' })) }),
  ];
  for (const body of wrong) {
    state.answer = [201, body];
    await assert.rejects(call(args), (e) => e.name === 'PivotaCommerceError' && e.detail.reason === 'basket_unavailable');
  }
  state.answer = [503, { error: 'temporarily_unavailable' }];
  await assert.rejects(call(args), (e) => e.name === 'PivotaCommerceError' && e.detail.reason === 'basket_unavailable');
});

test('the caller identity must be one a basket link can carry', async t => {
  const { state, error, surface } = await fixture(t);
  assert.equal((await error(args, { ...session, user_ref: 'buyer@example.com' })).detail.reason, 'buyer_identity_unsupported');
  assert.equal((await error(args, { ...session, agent_id: '_partner' })).detail.reason, 'agent_identity_unsupported');
  await assert.rejects(surface.callTool('create_basket', args, { ...session, acp_session_id: '' }), { name: 'IdentityRequiredError' });
  assert.equal(state.calls.length, 0);
});

test('the schema refuses what the tool does not accept', async t => {
  const { state, surface } = await fixture(t);
  for (const bad of [
    { ...args, market_country: 'CA' }, { ...args, extra: 1 }, { ...args, items: [] },
    { ...args, items: Array.from({ length: 21 }, (_, i) => ({ product_url: `https://s.example/products/p${i}` })) },
    { ...args, items: [{ product_url: TINT, quantity: 11 }] }, { ...args, items: [{ product_url: TINT, quantity: 1.5 }] },
    { ...args, items: [{ product_url: TINT, note: 'gift' }] }, { ...args, items: [{ product_url: TINT, variant_id: 101 }] },
  ]) {
    await assert.rejects(surface.callTool('create_basket', bad, session), JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(state.calls.length, 0);
});

test('do not direct a basket to onboarding on HTTP 429', async t => {
  const { state, error } = await fixture(t);
  state.answer = [429, { error: 'agent_go_live_required' }];
  const out = await error(args);
  assert.ok(!out?.detail?.go_live_url);
});
