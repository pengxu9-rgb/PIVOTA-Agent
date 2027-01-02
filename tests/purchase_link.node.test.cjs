'use strict';
// Full native surface and real purchase clients, local synthetic input, no network.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { verifyLinkToken } = require('../src/agenpas/linkToken');
const { projectPurchaseView, consentToRecord } = require('../src/agenpas/view');

const flags = {
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1',
  AGENT_PURCHASE_LINK_ENABLED: '1', AGENPAS_ENABLED: '1', AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_RAILS: 'a2a', AGENPAS_PUBLIC_BASE_URL: 'https://buyer.example',
  AGENPAS_LINK_SECRET: 'local-purchase-link-test-secret-123456789',
  AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(32), AGENPAS_INTERNAL_CONSENT_KEY: 'w'.repeat(32),
  AGENPAS_HOSTED_HOSTS: 'pay.example', AGENPAS_LEGAL_HOSTS: 'legal.example',
};
const session = { user_ref: 'user_a', acp_session_id: 'session_a', agent_id: 'partner_a' };
const auth = { 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'test-buyer' };
const ap = 'ap_' + '1'.repeat(24), pp = 'pp_' + '2'.repeat(24);
const baseUrl = 'https://backend.example', create = baseUrl + '/agent/v2/commerce/purchases';
const pdp = 'https://shop.example/products/item';
const link = { merchant_domain: 'shop.example', product_url: pdp + '?utm_source=test&variant=111', variant_id: '111', quantity: 1 };
const prepare = { ...link, market_country: 'US' };
const start = {
  ...link, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD',
  customer_email: 'buyer@example.test', consent_version: 'fixture-1',
  shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' },
};
const selection = {
  merchant_domain: link.merchant_domain, market: 'US', currency: 'USD', unit_price_minor: 1234, quantity: 1,
  product_key: 'private-product-key', variant_key: 'private-variant-key', variant_id: '111',
  product_name: 'Sample', variant_title: 'Small', item_source: 'cart_link',
};
const purchase = {
  purchase_id: pp, rail_purchase_id: ap, rail: 'a2a', state: 'needs_payment_method', poll_after_seconds: 5,
  next_action: { kind: 'card_binding', consent_required: true }, detail: { id: ap },
};

async function fixture(t, overrides = {}, gatewayIdentity) {
  const env = { ...flags, ...overrides };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  });
  const m = await import('../mcp-server/src/commerceToolSurface.js');
  const { agentPurchaseOrder } = await import('../safety-kernel/src/protocol/canonicalExecutor.js');
  const state = {
    auth, calls: [], reads: 0, logs: [],
    prepare: [200, { selection, execution_rail: 'a2a' }], create: [202, { purchase_id: ap, rail: 'a2a', rail_state: 'opened' }], read: [200, purchase],
  };
  const capture = entry => state.logs.push(entry);
  const deps = {
    gatewayIdentity, authHeaders: () => state.auth, baseUrl, logger: { warn: capture, info: capture },
    fetchImpl: async (url, request) => {
      const route = url === create + '/prepare' ? 'prepare' : url === create ? 'create' : url === create + '/' + ap ? 'read' : 'unexpected';
      state.calls.push({ route, url, ...request, body: request.body && JSON.parse(request.body) });
      if (state[route] instanceof Error) throw state[route];
      const [status, result] = state[route];
      return { status, text: async () => JSON.stringify(result) };
    },
  };
  const surface = m.createCommerceToolSurface({
    async execute(op) {
      if (op === 'get_order') return agentPurchaseOrder(pp, { kind: 'accepted', purchase: state.read[1] });
      state.reads++;
      if (op === 'get_product') return { product: null };
      throw new Error('unexpected operation');
    },
  }, {
    cache: false, log: deps.logger, orchestratedPurchase: {
      createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps),
      agenpasLink: createAgenpasLinkMinter(), doorReader: { async readVariant() { state.reads++; } },
    },
  });
  const call = (name, args, ctx = session) => surface.callTool(name, args, ctx);
  async function error(name, args, ctx) {
    try { await call(name, args, ctx); } catch (e) { return JSON.parse(m.toToolError(e).content[0].text).error; }
    assert.fail('expected refusal');
  }
  return { state, surface, call, error, m };
}

test('read one public product independently of purchase and consent settings', async t => {
  const name = 'read_storefront_product';
  const { surface, state, call } = await fixture(t, {
    ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1', AGENPAS_CONSENT_ENABLED: '0',
    AGENT_PURCHASE_LINK_ENABLED: '0', ORCHESTRATED_PURCHASE_TOOL_ENABLED: '0',
  }, policyIdentity);
  assert.equal(surface.isCommerceTool(name, 'ucp'), false);
  assert.equal(surface.isCommerceTool('prepare_purchase'), false);
  assert.ok(surface.tools.find(tool => tool.name === name).annotations.readOnlyHint);
  const args = { product_url: pdp, variant_id: 'item-2' };
  const product = { ...args, merchant_domain: link.merchant_domain, market: 'US', currency: 'USD', source: 'ucp',
    available: false, product_name: 'Sample', observed_price_minor: 1234 };
  state.prepare = [200, { product_read: product }];
  assert.deepEqual(await call(name, args), { product, readable: true, can_start_purchase: false,
    checkout_readiness: 'not_checked', payment_readiness: 'not_checked' });
  assert.equal(state.calls[0].headers[policyHeader], 'guest-browser-v5');
  assert.deepEqual(state.calls[0].body, { ...args, purpose: 'product_read', item_source: 'cart_link',
    merchant_domain: link.merchant_domain, quantity: 1, market_country: 'US' });
  assert.equal((await call(name, { product_url: pdp })).product.variant_id, args.variant_id);
  assert.ok(!Object.hasOwn(state.calls[1].body, 'variant_id'));
  for (const bad of [{ variant_id: null }, { shipping_address: {} }, { payment_preference: {} }, { market_country: 'xx' },
    { product_url: 7 }]) {
    await assert.rejects(call(name, { ...args, ...bad }));
  }
  // A link problem is an answer about the link. No store and no backend is asked.
  for (const [product_url, reason] of [[pdp + '?a=1', 'link_unknown_parameter'],
    ['https://shop.example/cart/add', 'link_unsupported_path']]) {
    const { message, ...rest } = await call(name, { ...args, product_url });
    assert.deepEqual(rest, { readable: false, can_start_purchase: false, checkout_readiness: 'not_checked',
      payment_readiness: 'not_checked', reason });
    assert.ok(message.length > 20);
  }
  await assert.rejects(call(name, args, {}));
  assert.equal(state.calls.length, 2);
  for (const bad of [{ variant_id: 'other' }, { available: 1 }, { currency: 'CAD' }, { observed_price_minor: 1.5 },
    { consent_version: 'unexpected' }, { checkout_url: pdp }, { product_name: '<script>' }]) {
    state.prepare = [200, { product_read: { ...product, ...bad } }];
    await assert.rejects(call(name, args));
  }
  state.prepare = [200, { selection, execution_rail: 'a2a' }];
  await assert.rejects(call(name, args));
  state.prepare = [409, { detail: { error: 'row_variant_unverified' } }];
  assert.equal((await call(name, args)).readable, false);
  assert.ok(state.calls.every(c => c.route === 'prepare'));
  process.env.AGENPAZ_PRODUCT_READ_ENABLED = '0';
  assert.ok(!surface.tools.some(t => t.name === name));
  await assert.rejects(call(name, args), { name: 'UnknownToolError' });
});

test('browsing distinguishes dated listings and allowlisted read failures from purchase evidence', async t => {
  const name = 'read_storefront_product';
  const { state, call } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  const args = { product_url: pdp, variant_id: 'item-2' };
  const product = { ...args, merchant_domain: link.merchant_domain, market: 'US', currency: 'USD',
    source: 'structured_page', available: true, product_name: 'Sample', observed_price_minor: 2150,
    observation_age_seconds: 3600 };
  state.prepare = [200, { product_read: product }];
  const answer = await call(name, args);
  assert.equal(answer.cached_observation, true);
  assert.match(answer.notice, /may have changed/);
  assert.equal(answer.can_start_purchase, false);
  assert.equal(answer.product.observation_age_seconds, 3600);
  for (const bad of [{ source: 'ucp' }, { price: 5 }, { payment_url: pdp }, { variant_id: 'different' },
    ...[0, -1, 3601, 1.5, null, '1'].map(observation_age_seconds => ({ observation_age_seconds }))]) {
    state.prepare = [200, { product_read: { ...product, ...bad } }];
    await assert.rejects(call(name, args));
  }
  for (const reason of ['store_timeout', 'store_response_stale', 'price_unverified', 'injected text']) {
    state.prepare = [409, { detail: { error: 'row_variant_unverified', verification_reason: reason } }];
    const refusal = await call(name, args);
    assert.equal(refusal.readable, false);
    assert.equal(refusal.can_start_purchase, false);
    assert.equal(refusal.reason, reason === 'injected text' ? undefined : reason);
    assert.ok(!JSON.stringify(refusal).includes('injected text'));
  }
  assert.ok(state.calls.every(c => c.route === 'prepare' && c.body.purpose === 'product_read'));
});

test('both the backend client and MCP projection independently suppress offers on dated observations', async () => {
  const { readStorefrontProduct } = await import('../mcp-server/src/storefrontRead.js');
  const promotion = require('../contracts/agenpaz-promotion-v1.json');
  const args = { product_url: pdp, variant_id: '111' };
  const product_read = { ...args, merchant_domain: link.merchant_domain, market: 'US', currency: 'USD',
    source: 'structured_page', available: true, product_name: 'Sample', observed_price_minor: 1234,
    observation_age_seconds: 1 };
  const client = createAgentPurchaseCreateClient({ baseUrl, authHeaders: () => auth,
    fetchImpl: async () => Response.json({ product_read, promotion }) });
  const result = await client.preparePurchase({ ...args, purpose: 'product_read', item_source: 'cart_link',
    merchant_domain: link.merchant_domain, quantity: 1, market_country: 'US' });
  assert.deepEqual(result, { kind: 'accepted', product_read });
  const view = await readStorefrontProduct(args, { preparePurchase: async () => ({ ...result, promotion }) });
  assert.equal(view.promotion, undefined);
  assert.equal(view.cached_observation, true);
  assert.deepEqual(view.product, product_read);
  assert.equal(view.can_start_purchase, false);
});

test('default off, native only; both purchase flags, consent and usable A2A page independently gate URL LISTING; only the gateway dials refuse a URL call', async t => {
  const { surface, state, m } = await fixture(t);
  const offered = name => surface.tools.find(tool => tool.name === name);
  assert.ok(offered('prepare_purchase').annotations.readOnlyHint);
  assert.match(offered('prepare_purchase').description, /Never call start_purchase without a verified selection/);
  assert.ok(offered('start_purchase').inputSchema.properties.product_url);
  assert.equal(surface.isCommerceTool('prepare_purchase'), true);
  assert.equal(surface.isCommerceTool('prepare_purchase', 'ucp'), false);
  assert.equal(m.ucpDialectSurface(surface).tools.some(o => o.name === 'prepare_purchase'), false);
  await assert.rejects(surface.callTool('prepare_purchase', prepare, session, { dialect: 'ucp' }), { name: 'UnknownToolError' });
  const gatewayDials = ['AGENT_PURCHASE_LINK_ENABLED', 'ORCHESTRATED_PURCHASE_TOOL_ENABLED', 'AGENT_PURCHASE_ORDER_READ_ENABLED'];
  const creates = () => state.calls.filter(c => c.route === 'create');
  for (const k of Object.keys(flags)) {
    if (k === 'AGENT_PURCHASE_LINK_ENABLED') delete process.env[k];
    else process.env[k] = k === 'AGENPAS_RAILS' ? 'reap' : '0';
    assert.equal(offered('prepare_purchase'), undefined, k);
    assert.equal(offered('start_purchase')?.inputSchema.properties.product_url, undefined, k);
    assert.equal(surface.isCommerceTool('prepare_purchase'), false);
    await assert.rejects(surface.callTool('prepare_purchase', prepare, session), { name: 'UnknownToolError' });
    const before = creates().length;
    if (gatewayDials.includes(k)) {
      await assert.rejects(surface.callTool('start_purchase', start, session));
      assert.equal(creates().length, before, k);
    } else {
      // A page check is LISTING only: the same URL call still reaches the backend (a retry must; see
      // commerceToolSurface.js startPurchaseCallSchema), and the backend alone admits a new attempt.
      assert.equal((await surface.callTool('start_purchase', start, session)).order_id, pp, k);
      assert.equal(creates().length, before + 1, k);
    }
    process.env[k] = flags[k];
  }
  assert.equal(state.calls.filter(c => c.route === 'prepare').length, 0);
  assert.ok(creates().every(c => JSON.stringify(c.body) === JSON.stringify(creates()[0].body)));
});

test('broken read or consent configuration unlists URL purchases even with minting enabled; a URL call still reaches only the backend', async t => {
  const { surface, state } = await fixture(t);
  for (const [k, value] of [
    ['AGENPAS_INTERNAL_READ_KEY', ''], ['AGENPAS_INTERNAL_CONSENT_KEY', ''],
    ['AGENPAS_INTERNAL_READ_KEY', flags.AGENPAS_INTERNAL_CONSENT_KEY],
    ['AGENPAS_HOSTED_HOSTS', ''], ['AGENPAS_LEGAL_HOSTS', '*.example'],
  ]) {
    process.env[k] = value;
    assert.equal(surface.isCommerceTool('prepare_purchase'), false);
    assert.equal(surface.tools.find(tool => tool.name === 'start_purchase').inputSchema.properties.product_url, undefined);
    const answer = await surface.callTool('start_purchase', start, session);
    assert.equal(answer.order_id, pp);
    process.env[k] = flags[k];
  }
  assert.ok(state.calls.every(c => c.route !== 'prepare'));
  assert.equal(state.reads, 0);
});

test('prepare uses the private authenticated hop only; stored selection includes no URL or backend keys', async t => {
  const { state, call } = await fixture(t);
  const answer = await call('prepare_purchase', prepare);
  const { product_key, variant_key, item_source, ...expected } = selection;
  assert.deepEqual(answer, { selection: expected });
  assert.equal(state.calls.length, 1);
  const [req] = state.calls;
  assert.equal(req.url, create + '/prepare');
  assert.equal(req.method, 'POST');
  assert.equal(req.redirect, 'error');
  assert.equal(req.headers['X-API-Key'], auth['X-API-Key']);
  assert.equal(req.headers['X-Agent-User-JWT'], auth['X-Agent-User-JWT']);
  assert.deepEqual(req.body, { ...prepare, product_url: pdp, item_source: 'cart_link' });
  assert.equal(state.reads, 0);
});

test('seller, product, variant and US scope are checked before any catalog or backend access', async t => {
  const { state, error } = await fixture(t);
  for (const bad of [
    { merchant_domain: 'other.example' }, { merchant_domain: 'shop.example.' }, { variant_id: undefined },
    { variant_id: '0111' }, { variant_id: 111 }, { variant_id: '112' }, { checkout_url: pdp },
    { agent_id: 'forged' }, { quantity: 0 }, { quantity: 11 }, { merchant_id: 'mixed' }, { product_id: 'mixed' },
    ...['http://shop.example/products/item', 'https://user@shop.example/products/item', 'https://shop.example:444/products/item',
      'https://shop.example/checkouts/order', 'https://shop.example/cart/111:1', 'https://shop.example/',
      pdp + '?variant=111&variant=112', pdp + '#variant=112', pdp + '?v%61riant=112', pdp + '?token=private',
      pdp + '?variant=111;variant=112', pdp + '/..', pdp + ' ', pdp + 'x'.repeat(2049),
    ].map(product_url => ({ product_url })),
  ]) {
    assert.equal((await error('prepare_purchase', { ...prepare, ...bad })).code, 'INVALID_ARGUMENTS');
    assert.equal((await error('start_purchase', { ...start, ...bad })).code, 'INVALID_ARGUMENTS');
  }
  for (const bad of [{ payment_preference: { rail: 'reap' } }, { payment_preference: { rail: 'a2a' } }, { payment_preference: [] }, { expected_unit_price_minor: 0 },
    { consent_version: '' }, { shipping_address: undefined }]) {
    assert.equal((await error('start_purchase', { ...start, ...bad })).code, 'INVALID_ARGUMENTS');
  }
  // A well-formed market or currency outside US scope is named as such (tests/market_not_supported.node.test.cjs).
  for (const bad of [{ expected_currency: 'CAD' }, { shipping_address: { ...start.shipping_address, country: 'CA' } }]) {
    assert.equal((await error('start_purchase', { ...start, ...bad })).code, 'MARKET_NOT_SUPPORTED');
  }
  assert.equal((await error('prepare_purchase', { ...prepare, market_country: 'CA' })).code, 'MARKET_NOT_SUPPORTED');
  assert.equal(state.calls.length + state.reads, 0);
});

test('requires a verified agent, buyer, session and both caller credentials', async t => {
  const { state, error } = await fixture(t);
  for (const [name, body] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
    state.auth = auth;
    for (const field of Object.keys(session)) {
      assert.equal((await error(name, body, { ...session, [field]: '' })).code, 'USER_AUTH_REQUIRED');
    }
    for (const field of Object.keys(auth)) {
      state.auth = { ...auth, [field]: '' };
      assert.equal((await error(name, body)).detail.reason, 'agent_api_key_required');
    }
  }
  assert.equal(state.calls.length + state.reads, 0);
});

test('only a matching, priced selection succeeds; ambiguity and backend outages do not become create calls', async t => {
  const { state, error } = await fixture(t);
  for (const change of [{ merchant_domain: 'else.example' }, { variant_id: '112' }, { market: 'CA' }, { currency: 'CAD' },
    { unit_price_minor: 0 }, { quantity: 2 }, { product_name: pdp }, { hosted_url: pdp }, { variant_key: '' }]) {
    state.prepare = [200, { selection: { ...selection, ...change }, execution_rail: 'a2a' }];
    assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
  }
  for (const [status, code] of [[404, 'not_available'], [409, 'row_not_found'], [409, 'product_ambiguous'], [400, 'invalid_request']]) {
    state.prepare = [status, { detail: { error: code } }];
    const failure = await error('prepare_purchase', prepare);
    assert.equal(failure.detail.reason, code);
    assert.equal(failure.message, 'This selection could not be verified. Check the product link and variant.');
  }
  for (const broken of [state.create, [503, {}], [200, { selection }], [200, { selection, execution_rail: 'shop_pay' }], [200, { selection, execution_rail: 'a2a', extra: true }], new Error('offline')]) {
    state.prepare = broken;
    assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
  }
  assert.ok(state.calls.every(c => c.route === 'prepare'));
  assert.equal(state.reads, 0);
});

test('only a preparing ChatGPT product-link start gets the Review and pay preview', async t => {
  const { readPreviewCard } = require('../src/agenpas/preview');
  const { state, call } = await fixture(t);
  const hosted = { ...session, hosted_purchase: true };
  const opened = { ...purchase, state: 'routing', rail_state: 'opened', next_action: null,
    detail: { id: ap, merchant_domain: link.merchant_domain, quantity: 1 } };
  state.read = [200, opened];
  async function card(name, ctx) {
    const result = await call(name, name === 'get_order' ? { order_id: pp } : start, ctx);
    const url = new URL(result.agenpas_url);
    return readPreviewCard({ token: url.searchParams.get('preview'), purchaseId: pp,
      aud: url.origin, secret: flags.AGENPAS_LINK_SECRET });
  }
  assert.deepEqual(await card('start_purchase', hosted), { summary: 'shop.example · 1 item', step: 'pay' });
  assert.equal((await card('get_order', hosted)).step, 'review');
  assert.equal((await card('start_purchase', session)).step, 'review');
  state.read = [200, { ...opened, next_action: { kind: 'shipping_address', consent_required: true } }];
  assert.notEqual((await card('start_purchase', hosted)).step, 'pay');
  state.read = [200, { ...opened, state: 'completed', rail_state: 'completed' }];
  assert.equal((await card('start_purchase', hosted)).step, 'done');
  state.read = new Error('read pending');
  const pending = await call('start_purchase', start, hosted);
  assert.equal(pending.read_pending, true);
  assert.equal(new URL(pending.agenpas_url).searchParams.has('preview'), false);
});

test('a stated payment method travels with a product link, and our own routing of it stays', async t => {
  const { state, call, error } = await fixture(t, { START_PURCHASE_PAYMENT_METHOD_ENABLED: '1' });
  const visa = { type: 'card', network: 'visa' };
  await call('start_purchase', { ...start, payment_method: visa });
  assert.deepEqual(state.calls[0].body.payment_method, visa);
  assert.deepEqual(state.calls[0].body.payment_preference, { rail: 'a2a', source: 'link_policy' });
  assert.equal((await error('start_purchase', { ...start, payment_method: { type: 'card' } })).code, 'INVALID_ARGUMENTS');
  assert.equal((await error('start_purchase', { ...start, payment_method: visa, payment_preference: { rail: 'a2a' } })).code, 'INVALID_ARGUMENTS');
});

test('one A2A create, original key on replay and a signed buyer page; never re-read the URL in the gateway', async t => {
  const { state, call, error } = await fixture(t, { START_PURCHASE_DOOR_READ_ENABLED: '1' });
  const { purchaseIdempotencyKey } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  const success = state.create;
  state.create = new Error('simulated lost response');
  assert.equal((await error('start_purchase', start)).code, 'CHECKOUT_OUTCOME_UNKNOWN');
  state.create = success;
  const answer = await call('start_purchase', start);
  assert.deepEqual(state.calls.map(c => c.route), ['create', 'create', 'read']);
  assert.equal(state.reads, 0);
  const [first, retry] = state.calls;
  assert.deepEqual(first.body, retry.body);
  assert.equal(first.body.idempotency_key, purchaseIdempotencyKey(start.idempotency_key));
  assert.deepEqual(first.body.payment_preference, { rail: 'a2a', source: 'link_policy' });
  assert.equal(first.body.product_url, pdp);
  assert.equal(first.body.variant_id, '111');
  assert.equal(first.body.expected_unit_price_minor, 1234);
  assert.equal(first.body.buyer.shipping_address.country, 'US');
  assert.equal(first.body.buyer.consent_version, start.consent_version);
  assert.equal(first.body.product_key, undefined);
  assert.equal(answer.order_id, pp);
  assert.equal(answer.agenpas_url, answer.next_action.action_url);
  const url = new URL(answer.agenpas_url);
  const verdict = verifyLinkToken(url.hash.slice(3), { purchaseId: pp, aud: url.origin, secret: flags.AGENPAS_LINK_SECRET });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.claims.agentId, session.agent_id);
  assert.equal(verdict.claims.userRef, session.user_ref);
  assert.ok(!JSON.stringify([state.logs, answer]).includes(pdp));
});

test('catalog IDs retain existing reads; a URL refusal or unreadable create cannot switch selectors or rails', async t => {
  const { state, error } = await fixture(t);
  const { product_url, merchant_domain, ...base } = start;
  await error('start_purchase', { ...base, product_id: 'missing', merchant_id: 'fixture' });
  assert.equal(state.reads, 1);
  for (const [response, code] of [
    [[409, { error: 'price_changed' }], 'PRICE_CHANGED'],
    [[409, { error: 'product_ambiguous' }], 'OPERATION_NOT_ALLOWED'],
    [[409, { error: 'idempotency_conflict' }], 'OPERATION_NOT_ALLOWED'],
    [[503, {}], 'CHECKOUT_OUTCOME_UNKNOWN'],
    [state.prepare, 'CHECKOUT_OUTCOME_UNKNOWN'],
  ]) {
    state.create = response;
    assert.equal((await error('start_purchase', start)).code, code);
  }
  assert.equal(state.reads, 1);
  assert.deepEqual(state.calls.map(c => c.route), Array(5).fill('create'));
});

test('a held start or owner read exposes polling only, even with a stale actionable reply', async t => {
  const { state, call } = await fixture(t);
  for (const hold of [{ reconciliation_required: true }, { detail: { reconciliation_required: true } },
    { retry_allowed: false }, { detail: { retry_allowed: false } }]) {
    const confirmed = hold.reconciliation_required || hold.detail?.reconciliation_required;
    state.read = [200, { ...purchase, ...hold, detail: {
      ...hold.detail, hosted_url: 'https://partner.example/approve', buyer_step: 'card', approval_deadline: 'old',
      contact_reentry_required: true, shipping_address_required: true, card_choice_required: true,
    } }];
    for (const result of [await call('start_purchase', start), await call('get_order', { order_id: pp })]) {
      assert.equal(result.reconciliation_required, confirmed);
      assert.equal(result.retry_allowed, false);
      assert.equal(result.order_id, pp);
      assert.equal(result.poll_after_seconds, 5);
      assert.equal(result.next_action, undefined);
      assert.equal(result.agenpas_url, undefined);
      assert.deepEqual(result.detail, { retry_allowed: false, ...(confirmed && { reconciliation_required: true }), contact_reentry_required: false });
    }
  }
});

// Both hold exits return early (commerceToolSurface: get_order's and start_purchase's reconciliation-hold returns), so
// each must still drop what names the payment provider. One call per exit, asserted on its own.
test('a held answer from either exit names no payment provider', async t => {
  const { state, call } = await fixture(t);
  // The read-back is of the purchase start_purchase opened (ap); its body carries every provider-naming field.
  state.read = [200, {
    ...purchase, executor: 'rail_managed', rail_state: 'awaiting_approval',
    reconciliation_required: true, reap_note: 'top', Prava_Ref: 'top',
    detail: { id: ap, state: 'awaiting_approval', reap_quote_expires_at: '2999-01-01T00:00:00Z', reap_order_id: 'o-1',
      prava_session: 's-1', rail: 'reap', executor: 'rail_managed', rail_purchase_id: ap, rail_state: 'awaiting_approval',
      merchant_domain: 'shop.example' },
  }];
  const hidden = ['rail', 'executor', 'rail_purchase_id', 'rail_state'];
  for (const [exit, result] of [['start_purchase', await call('start_purchase', start)], ['get_order', await call('get_order', { order_id: pp })]]) {
    assert.equal(result.reconciliation_required, true, `${exit}: precondition, the hold exit answered`);
    assert.equal(result.next_action, undefined, `${exit}: precondition, the hold exit answered`);
    assert.equal(result.order_id, pp, exit);
    for (const part of [result, result.detail]) {
      for (const field of hidden) assert.equal(Object.hasOwn(part, field), false, `${exit}: ${field}`);
      assert.deepEqual(Object.keys(part).filter(k => /reap|prava/i.test(k)), [], exit);
    }
    assert.equal(Object.hasOwn(result.detail, 'id'), false, `${exit}: detail.id`);
    assert.equal(Object.hasOwn(result.detail, 'state'), false, `${exit}: detail.state`);
    assert.equal(result.detail.merchant_domain, 'shop.example', exit);
    assert.doesNotMatch(JSON.stringify(result), /reap|prava|rail_managed|a2a|awaiting_approval|ap_/i, exit);
  }
});

test('an already open buyer page switches to checking while held and accepts a later confirmed order', () => {
  const opts = { purchaseId: pp, hostedHosts: ['pay.example'], consentEnabled: true, cardPicker: true, collectShipping: true, reconciliationHold: true };
  const stale = { ...purchase, state: 'awaiting_buyer_authorization',
    next_action: { kind: 'approval', url: 'https://pay.example/approve', expires_at: '2999-01-01T00:00:00Z' } };
  assert.equal(projectPurchaseView(stale, opts).action.kind, 'approval');
  for (const flags of [{ reconciliation_required: true }, { detail: { retry_allowed: false } }]) {
    for (const state of ['needs_payment_method', 'awaiting_buyer_authorization', 'locking', 'placing', 'expired', 'failed', 'refused']) {
      const body = { ...stale, ...flags, state };
      const view = projectPurchaseView(body, opts);
      assert.equal(view.screen, 'outcome_unknown');
      assert.equal(view.outcome.retry_hint, false);
      assert.equal(view.action, null);
      assert.equal(view.poll_after_seconds, 5);
      assert.equal(view.terminal, false);
      assert.equal(consentToRecord(body, opts), null);
    }
  }
  const done = projectPurchaseView({ ...purchase, state: 'completed', order_reference: '101', retry_allowed: false }, opts);
  assert.equal(done.screen, 'done');
  assert.equal(done.terminal, true);
  assert.equal(done.order.reference, '101');
});

test('poll-only results suppress action aliases and retry hints without losing a completed receipt', async t => {
  const { state, call } = await fixture(t);
  const action = { action_url: 'https://stale.example/pay' };
  const stale = { action, buyer_action: action, requires_action: action, checkout_url: action.action_url,
    retry_hint: true, outcome: { retry_hint: true }, terminal: true };
  for (const status of ['expired', 'failed', 'refused', 'completed']) {
    state.read = [200, { ...purchase, ...stale, state: status, detail: { ...stale, retry_allowed: false },
      ...(status === 'completed' && { order_reference: '101' }) }];
    for (const answer of [await call('start_purchase', start), await call('get_order', { order_id: pp })]) {
      assert.equal(answer.state, status);
      assert.equal(answer.order_reference, status === 'completed' ? '101' : undefined);
      assert.equal(answer.agenpas_url, undefined);
      assert.ok(!JSON.stringify(answer).includes('stale.example'));
      for (const part of [answer, answer.detail]) {
        assert.equal(part.terminal, status === 'completed');
        assert.equal(part.retry_hint, false);
        assert.equal(part.outcome.retry_hint, false);
        assert.equal(part.retry_allowed, false);
      }
    }
  }
});

const collectFlags = { AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED: '1', AGENPAS_COLLECT_SHIPPING: '1' };
const { shipping_address: address, customer_email: email, ...withoutContact } = start;
const hostedStart = { ...withoutContact, collect_shipping: true };

async function nativeAdapter(surface) {
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  const { mcpStorefrontCartSurface } = await import('../mcp-server/src/mcpStorefrontCart.js');
  const { getOffersEmptyReasonSurface } = await import('../mcp-server/src/getOffersEmptyReasonDoor.js');
  const { partnerDoorSurface } = await import('../mcp-server/src/partnerDoorOneProductId.js');
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const storefront = mcpStorefrontCartSurface(surface, { enabled: true });
  const partner = partnerDoorSurface(getOffersEmptyReasonSurface(storefront, { enabled: true }), { enabled: true });
  const adapter = createRemoteMcpAdapter(globalCatalogShadowSurface(partner), {
    authenticate(req) {
      if (req.authInfo?.invoke_authenticated !== true) throw new Error('authentication required');
      return { sessionContext: req.authInfo.sessionContext };
    },
    resolveSessionContext: (_req, verified) => verified.sessionContext,
  });
  return async (name, args, context = session) => {
    const reply = await adapter.handleJsonRpc({
      authInfo: context && { invoke_authenticated: true, sessionContext: context },
      body: { jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list',
        ...(name && { params: { name, arguments: args } }) },
    });
    if (reply.body.error) return reply.body.error;
    const result = reply.body.result;
    return name ? JSON.parse(result.content[0].text) : result.tools;
  };
}

test('direct and hosted previews preserve conditional offers separately from price, consent and discovery', async t => {
  const { state, surface } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  const rpc = await nativeAdapter(surface);
  const promotion = { status: 'conditional', currency: 'USD', checkout_verified: false, offers: [
    { kind: 'free_shipping', threshold_minor: 5900, boundary: 'unknown', restrictions: ['region'] },
    { kind: 'quantity', minimum_quantity: 4, percent_bps: 1000 },
  ] };
  const read = { product_url: pdp, variant_id: '111' };
  const product_read = { ...read, merchant_domain: link.merchant_domain, market: 'US', currency: 'USD', source: 'ucp',
    available: true, product_name: 'Sample', observed_price_minor: 1234 };
  for (const hosted of [false, true]) {
    const context = { ...session, hosted_purchase: hosted };
    const listed = await rpc(null, {}, context);
    const { GUIDANCE } = require('../src/services/agenpazPromotion');
    for (const name of ['read_storefront_product', 'prepare_purchase']) {
      assert.ok(listed.find(tool => tool.name === name).description.includes(GUIDANCE.trim()), name);
    }
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    const terms = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: 'offer-v1' } : {};
    for (const [operation, args, fields] of [
      ['prepare_purchase', prepare, { selection, execution_rail: 'a2a', ...terms }],
      ['read_storefront_product', read, { product_read }],
    ]) {
      state.prepare = [200, fields];
      const legacy = await rpc(operation, args, context);
      assert.equal(legacy.error, undefined);
      assert.equal(legacy.promotion, undefined);
      if (operation === 'prepare_purchase') {
        assert.equal(legacy.selection.unit_price_minor, 1234);
        assert.equal(legacy.consent_version, terms.consent_version);
      } else assert.equal(legacy.can_start_purchase, false);
      state.prepare = [200, { ...fields, promotion }];
      assert.deepEqual(await rpc(operation, args, context), { ...legacy, promotion });
      for (const bad of [{ ...promotion, currency: 'CAD' }, { ...promotion, checkout_verified: true },
        { ...promotion, offers: [{ kind: 'coupon', code: 'PRIVATE' }] }, null]) {
        state.prepare = [200, { ...fields, promotion: bad }];
        assert.deepEqual(await rpc(operation, args, context), legacy);
      }
      state.prepare = [200, { ...fields, promotion, extra: true }];
      assert.ok((await rpc(operation, args, context)).error);
    }
    const before = state.calls.length;
    for (const [name, args] of [['prepare_purchase', prepare], ['read_storefront_product', read], ['start_purchase', start]]) {
      assert.ok((await rpc(name, { ...args, promotion }, context)).error);
    }
    assert.equal(state.calls.length, before, 'caller-provided promotions never reach the backend');
  }
  assert.ok(state.calls.every(c => c.route === 'prepare' && !Object.hasOwn(c.body, 'promotion')));
  assert.doesNotMatch(JSON.stringify(state.logs), /PRIVATE|threshold_minor/);
});

test('a preview carries what the store cart charged, and no answer about it can fail the preview', async t => {
  const { state, surface } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  const rpc = await nativeAdapter(surface);
  const { CART_CHECK_NOTES } = require('../src/services/agenpazPromotion');
  const promotion = require('../contracts/agenpaz-promotion-v1.json');
  const header = 'X-Pivota-Cart-Check';
  const cart_check = { status: 'checked', source: 'shopify_cart', variant_id: selection.variant_id, quantity: selection.quantity,
    currency: 'USD', items_minor: 1234 * selection.quantity, discount_minor: 234, subtotal_minor: 1234 * selection.quantity - 234,
    checked_at: '2026-01-02T03:04:05Z' };
  const unknown = { status: 'not_checked', note: CART_CHECK_NOTES.not_checked };
  for (const hosted of [false, true]) {
    const context = { ...session, hosted_purchase: hosted };
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    const terms = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: 'offer-v1' } : {};
    const fields = { selection, execution_rail: 'a2a', ...terms };
    const ask = async body => { state.prepare = [200, body]; return rpc('prepare_purchase', prepare, context); };
    const legacy = await ask(fields);
    assert.equal(legacy.error, undefined);
    assert.equal(legacy.cart_check, undefined);
    assert.equal(state.calls.at(-1).headers[header], 'v1');
    const both = await ask({ ...fields, promotion, cart_check });
    assert.deepEqual(both, { ...legacy, promotion, cart_check: { ...cart_check, note: CART_CHECK_NOTES.applied } });
    assert.equal(both.selection.unit_price_minor, 1234, 'a discount never changes the previewed price');
    for (const bad of [{ status: 'not_checked' }, null, { ...cart_check, variant_id: '999' }, { ...cart_check, html: '<b>' }]) {
      assert.deepEqual(await ask({ ...fields, cart_check: bad }), { ...legacy, cart_check: unknown });
    }
    assert.ok((await ask({ ...fields, cart_check, extra: true })).error);
    assert.ok((await ask({ ...fields, execution_rail: 'reap', cart_check })).error);
    const before = state.calls.length;
    for (const [name, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
      assert.ok((await rpc(name, { ...args, cart_check }, context)).error);
    }
    assert.equal(state.calls.length, before, 'a caller cannot state a cart check');
  }
  // Neither a product read nor a list of options asks for one.
  await rpc('read_storefront_product', { product_url: pdp, variant_id: '111' }, session);
  assert.equal(state.calls.at(-1).headers[header], undefined);
  const { length } = state.calls;
  await rpc('prepare_purchase', { product_url: pdp, quantity: 1, market_country: 'US' }, session);
  assert.equal(state.calls.length, length + 1);
  assert.ok(!Object.hasOwn(state.calls.at(-1).body, 'variant_id'));
  assert.equal(state.calls.at(-1).headers[header], undefined);
});

test('the private preview opt-out applies only to one US unit over OAuth', async () => {
  const hosted = { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'fixture' };
  const headers = [];
  for (const [credentials, input, expected] of [
    [hosted, prepare, undefined], [auth, prepare, 'v1'], [hosted, { ...prepare, quantity: 2 }, 'v1'],
    [hosted, { ...prepare, market_country: 'CA' }, 'v1'], [hosted, { ...prepare, purpose: 'product_read' }, undefined],
  ]) {
    const client = createAgentPurchaseCreateClient({ baseUrl, authHeaders: () => credentials, suppressTrialCart: () => true,
      fetchImpl: async (_url, req) => {
        headers.push(req.headers);
        return { status: 409, text: async () => '{"error":"row_variant_unverified"}' };
      } });
    await client.preparePurchase({ ...input, item_source: 'cart_link' });
    assert.equal(headers.at(-1)['X-Pivota-Cart-Check'], expected);
  }
  assert.equal(headers.length, 5);
});

test('hosted contact is a separate live gate for URL purchases and preserves both existing address contracts', async t => {
  const { state, surface, error } = await fixture(t, collectFlags);
  const rpc = await nativeAdapter(surface);
  const schema = async () => (await rpc()).find(item => item.name === 'start_purchase').inputSchema;
  for (const flag of Object.keys(collectFlags)) {
    delete process.env[flag];
    assert.equal((await schema()).properties.collect_shipping, undefined);
    if (flag === 'AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED') {
      // The gateway's own dial refuses the argument.
      assert.equal((await rpc('start_purchase', hostedStart)).error.code, 'INVALID_ARGUMENTS');
    } else {
      // The page's collection is LISTING only: the call (a retry, perhaps) reaches the backend unchanged.
      assert.equal((await rpc('start_purchase', hostedStart)).order_id, pp);
    }
    process.env[flag] = '1';
  }
  assert.deepEqual(state.calls.map(c => c.route), ['create', 'read']);
  state.calls.length = 0;
  const Ajv = require('ajv');
  const valid = new Ajv({ strict: false }).compile(await schema());
  const ids = { ...withoutContact, merchant_id: 'm', product_id: 'p' };
  delete ids.merchant_domain;
  delete ids.product_url;
  assert.ok(valid(start));
  assert.ok(valid(hostedStart));
  assert.ok(valid({ ...ids, shipping_address: address, customer_email: email }));
  for (const bad of [withoutContact, { ...withoutContact, customer_email: email }, ids,
    { ...ids, collect_shipping: true }, { ...ids, shipping_address: address, collect_shipping: true },
    { ...hostedStart, customer_email: email }, { ...hostedStart, customer_email: null },
    { ...hostedStart, shipping_address: null }, { ...hostedStart, shipping_address: address },
    { ...hostedStart, payment_preference: { rail: 'a2a' } },
    { ...hostedStart, variant_id: undefined }, { ...hostedStart, consent_version: '' },
    { ...hostedStart, expected_unit_price_minor: 0 }, { ...hostedStart, idempotency_key: undefined },
    ...[false, null, 1, 'true'].map(collect_shipping => ({ ...start, collect_shipping }))]) {
    assert.equal(valid(bad), false);
    assert.equal((await error('start_purchase', bad)).code, 'INVALID_ARGUMENTS');
  }
  // A well-formed currency outside US scope: refused by the schema, and named as such by the tool.
  assert.equal(valid({ ...hostedStart, expected_currency: 'CAD' }), false);
  assert.equal((await error('start_purchase', { ...hostedStart, expected_currency: 'CAD' })).code, 'MARKET_NOT_SUPPORTED');
  assert.equal(state.calls.length + state.reads, 0);
  await rpc('start_purchase', start);
  assert.equal(state.calls[0].body.buyer.email, email);
  assert.equal(state.calls[0].body.buyer.shipping_address.country, 'US');
});

test('native hosted shipping requires verified identity, posts consent only and replays without contact or catalog reads', async t => {
  const { state, surface } = await fixture(t, collectFlags);
  const rpc = await nativeAdapter(surface);
  assert.equal((await rpc('start_purchase', hostedStart, null)).code, -32001);
  assert.equal((await rpc('start_purchase', hostedStart, { ...session, agent_id: '' })).error.code, 'USER_AUTH_REQUIRED');
  state.auth = { 'X-API-Key': 'fixture' };
  assert.equal((await rpc('start_purchase', hostedStart)).error.detail.reason, 'agent_api_key_required');
  assert.equal(state.calls.length, 0);
  state.auth = auth;
  const action = { kind: 'shipping_address', consent_required: true, expires_at: '2999-01-01T00:00:00Z' };
  state.read = [200, { ...purchase, state: 'routing', rail_state: 'opened', next_action: action,
    detail: { id: ap, state: 'opened', buyer_step: action } }];
  const good = state.create;
  state.create = new Error('response lost');
  const failed = await rpc('start_purchase', hostedStart, { ...session, claims: { email, email_verified: true } });
  assert.equal(failed.error.code, 'CHECKOUT_OUTCOME_UNKNOWN');
  assert.match(failed.error.recovery, /same idempotency_key/);
  state.create = good;
  const opened = await rpc('start_purchase', hostedStart);
  const status = await rpc('get_order', { order_id: pp });
  for (const result of [opened, status]) {
    assert.equal(result.order_id, pp);
    assert.equal(result.next_action.kind, 'shipping_address');
    assert.equal(result.next_action.consent_required, true);
    assert.equal(result.next_action.action_url, result.agenpas_url);
    assert.ok(verifyLinkToken(new URL(result.agenpas_url).hash.slice(3),
      { purchaseId: pp, aud: flags.AGENPAS_PUBLIC_BASE_URL, secret: flags.AGENPAS_LINK_SECRET }).ok);
  }
  assert.deepEqual(state.calls.map(c => c.route), ['create', 'create', 'read']);
  const [first, replay] = state.calls;
  assert.deepEqual(first.body, replay.body);
  assert.deepEqual(first.body.buyer, { consent_version: start.consent_version });
  assert.equal(first.body.collect_shipping, undefined);
  assert.deepEqual(first.body.payment_preference, { rail: 'a2a', source: 'link_policy' });
  assert.equal(state.reads, 0);
  assert.ok(!JSON.stringify([first.body, opened, status, state.logs]).includes(email));
});

test('backend rejection of hosted shipping never switches payment path or tries to fill in contact', async t => {
  const { state, surface } = await fixture(t, collectFlags);
  const rpc = await nativeAdapter(surface);
  for (const [status, code] of [[400, 'invalid_request'], [404, 'not_available'], [409, 'idempotency_conflict']]) {
    state.create = [status, { detail: { error: code } }];
    const response = await rpc('start_purchase', hostedStart);
    assert.equal(response.error.code, 'OPERATION_NOT_ALLOWED');
    assert.equal(response.agenpas_url, undefined);
  }
  assert.deepEqual(state.calls.map(c => c.route), ['create', 'create', 'create']);
  assert.equal(state.reads, 0);
  assert.ok(state.calls.every(c => JSON.stringify(c.body) === JSON.stringify(state.calls[0].body)));
});

test('the two link dials read the same truthy spellings as the other purchase dials (1/true/yes/on, any case)', async t => {
  const { surface } = await fixture(t, collectFlags);
  const { purchaseFlagOn, productLinkPurchaseEnabled, orchestratedPurchaseToolEnabled } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  const listed = () => surface.tools.some(tool => tool.name === 'prepare_purchase');
  const hosted = () => Boolean(surface.tools.find(tool => tool.name === 'start_purchase')?.inputSchema.properties.collect_shipping);
  for (const value of ['1', 'true', 'TRUE', 'yes', 'Yes', 'on', ' ON ']) {
    process.env.AGENT_PURCHASE_LINK_ENABLED = value;
    process.env.AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED = value;
    assert.equal(listed(), true, value);
    assert.equal(hosted(), true, value);
    assert.equal(productLinkPurchaseEnabled(process.env), true, value);
    // The same reading as the orchestrated tool's own dial.
    assert.equal(purchaseFlagOn('ORCHESTRATED_PURCHASE_TOOL_ENABLED', { ORCHESTRATED_PURCHASE_TOOL_ENABLED: value }),
      orchestratedPurchaseToolEnabled({ ORCHESTRATED_PURCHASE_TOOL_ENABLED: value, AGENT_PURCHASE_ORDER_READ_ENABLED: '1' }));
  }
  for (const value of ['', '0', 'false', 'off', 'no', '2', 'enabled']) {
    process.env.AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED = value;
    process.env.AGENT_PURCHASE_LINK_ENABLED = '1';
    assert.equal(hosted(), false, value);
    process.env.AGENT_PURCHASE_LINK_ENABLED = value;
    assert.equal(listed(), false, value);
    assert.equal(productLinkPurchaseEnabled(process.env), false, value);
  }
});

test('an unknown outcome is retried with the SAME arguments after any buyer-page check flips off; only the gateway dials refuse it', async t => {
  const { state, surface, call, error } = await fixture(t, collectFlags);
  const all = { ...flags, ...collectFlags };
  const opened = state.create;
  const pageChecks = [['AGENPAS_ENABLED', '0'], ['AGENPAS_CONSENT_ENABLED', '0'], ['AGENPAS_RAILS', 'reap'],
    ['AGENPAS_PUBLIC_BASE_URL', ''], ['AGENPAS_INTERNAL_READ_KEY', ''], ['AGENPAS_HOSTED_HOSTS', ''],
    ['AGENPAS_LEGAL_HOSTS', '*.example'], ['AGENPAS_COLLECT_SHIPPING', '0']];
  for (const args of [start, hostedStart]) {
    for (const [k, value] of pageChecks) {
      state.calls.length = 0;
      state.create = new Error('response lost');
      assert.equal((await error('start_purchase', args)).code, 'CHECKOUT_OUTCOME_UNKNOWN');
      process.env[k] = value;
      // Not listed any more (prepare_purchase or collect_shipping) ...
      const listed = surface.tools.find(tool => tool.name === 'start_purchase').inputSchema.properties;
      assert.ok(!listed.collect_shipping, k);
      // ... but the identical retry is not refused locally: it reaches the backend, which replays the key.
      state.create = opened;
      const answer = await call('start_purchase', args);
      assert.equal(answer.order_id, pp, k);
      const creates = state.calls.filter(c => c.route === 'create');
      assert.equal(creates.length, 2, k);
      assert.deepEqual(creates[0].body, creates[1].body, k);
      process.env[k] = all[k];
    }
  }
  // The gateway's own dials still refuse, before any request: the link dial and the tool for a URL call, and the
  // hosted-shipping dial for collect_shipping.
  state.calls.length = 0;
  for (const [k, args, code] of [['AGENT_PURCHASE_LINK_ENABLED', start, 'INVALID_ARGUMENTS'],
    ['AGENT_PURCHASE_LINK_ENABLED', hostedStart, 'INVALID_ARGUMENTS'],
    ['AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED', hostedStart, 'INVALID_ARGUMENTS']]) {
    process.env[k] = '0';
    assert.equal((await error('start_purchase', args)).code, code, k);
    process.env[k] = all[k];
  }
  process.env.ORCHESTRATED_PURCHASE_TOOL_ENABLED = '0';
  await assert.rejects(surface.callTool('start_purchase', start, session), { name: 'UnknownToolError' });
  process.env.ORCHESTRATED_PURCHASE_TOOL_ENABLED = '1';
  assert.equal(state.calls.length, 0);
  assert.equal(state.reads, 0);
});

test('URL start: seller_excluded and attempt_retired (409) are definite refusals; elsewhere, and on a catalog create, they stay unknown', async t => {
  const { state, error } = await fixture(t);
  for (const [code, message] of [['seller_excluded', /seller is not available through Pivota/], ['attempt_retired', /permanently closed without a purchase/]]) {
    for (const envelope of [{ detail: { error: code } }, { error: code }]) {
      state.create = [409, envelope];
      const refusal = await error('start_purchase', start);
      assert.equal(refusal.code, 'OPERATION_NOT_ALLOWED', code);
      assert.deepEqual(refusal.detail, { reason: 'purchase_refused', refusal_code: code });
      assert.match(refusal.message, message);
      assert.doesNotMatch(refusal.recovery, /same idempotency_key/);
    }
    // Any other status is not the documented refusal: the outcome stays unknown.
    for (const status of [400, 403, 503]) {
      state.create = [status, { detail: { error: code } }];
      assert.equal((await error('start_purchase', start)).code, 'CHECKOUT_OUTCOME_UNKNOWN', `${code} ${status}`);
    }
  }
  // seller_excluded keeps the "check first" hedge: a same-key call still in flight may have passed the check.
  state.create = [409, { detail: { error: 'seller_excluded' } }];
  assert.match((await error('start_purchase', start)).recovery, /check it with get_order before starting another/);
  // The catalog create (no product_url) is not verified for every rail it may reach: unknown, as before.
  const catalog = createAgentPurchaseCreateClient({
    baseUrl, authHeaders: () => auth, fetchImpl: async () => ({ status: 409, text: async () => JSON.stringify({ detail: { error: 'seller_excluded' } }) }),
  });
  for (const code of ['seller_excluded', 'attempt_retired']) {
    const client = createAgentPurchaseCreateClient({
      baseUrl, authHeaders: () => auth, fetchImpl: async () => ({ status: 409, text: async () => JSON.stringify({ detail: { error: code } }) }),
    });
    assert.equal((await client.startPurchase({ item_source: 'cart_link', merchant_domain: 'shop.example', product_key: 'k' })).kind, 'unavailable', code);
    assert.equal((await client.startPurchase({ item_source: 'cart_link', product_url: pdp })).kind, 'refused', code);
  }
  assert.equal((await catalog.preparePurchase({ ...prepare, item_source: 'cart_link' })).code, 'seller_excluded');
});

test('prepare: 401, 403 (or the private hop refusing), seller_excluded and a missing credential each read as what they are', async t => {
  const { state, error } = await fixture(t);
  const outage = 'The merchant is temporarily unreachable. Please try again shortly.';
  const unverified = 'This selection could not be verified. Check the product link and variant.';
  const cases = [
    [[401, { detail: { error: 'invalid_api_key' } }], 'caller_credentials_rejected', /credentials were rejected/],
    [[403, { detail: { error: 'forbidden' } }], 'prepare_not_authorized', /not authorized to check product links, or the service is not configured/],
    [[403, {}], 'prepare_not_authorized', /not authorized/],
    [Object.assign(new Error('backend_iam_rejected'), { code: 'backend_iam_rejected' }), 'prepare_not_authorized', /not authorized/],
    [[409, { detail: { error: 'seller_excluded' } }], 'seller_excluded', /^This seller is not available through Pivota\.$/],
    [[409, { error: 'seller_excluded' }], 'seller_excluded', /^This seller is not available through Pivota\.$/],
  ];
  for (const [answer, reason, message] of cases) {
    state.prepare = answer;
    const refusal = await error('prepare_purchase', prepare);
    assert.equal(refusal.code, 'OPERATION_NOT_ALLOWED', reason);
    assert.equal(refusal.detail.reason, reason);
    assert.match(refusal.message, message);
    assert.notEqual(refusal.message, outage);
    assert.notEqual(refusal.message, unverified);
    assert.equal(refusal.retriable, false);
  }
  state.auth = { 'X-API-Key': 'fixture' };
  const missing = await error('prepare_purchase', prepare);
  assert.equal(missing.detail.reason, 'agent_api_key_required');
  assert.notEqual(missing.message, unverified);
  state.auth = auth;
  // A seller_excluded at another status, a 5xx or a plain transport fault is still an outage.
  for (const answer of [[503, { detail: { error: 'seller_excluded' } }], [500, {}], new Error('offline')]) {
    state.prepare = answer;
    assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
  }
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('reconciliation hold OFF (the product-link path off): view and tool answers are exactly as before', async t => {
  // The page: without reconciliationHold, a held body projects exactly like the same body without the hold fields.
  const opts = { purchaseId: pp, hostedHosts: ['pay.example'], consentEnabled: true, cardPicker: true, collectShipping: true };
  const stale = { ...purchase, state: 'awaiting_buyer_authorization',
    next_action: { kind: 'approval', url: 'https://pay.example/approve', expires_at: '2999-01-01T00:00:00Z' } };
  for (const extra of [{ reconciliation_required: true }, { retry_allowed: false }, { detail: { id: ap, retry_allowed: false } }]) {
    for (const state of ['needs_payment_method', 'awaiting_buyer_authorization', 'expired', 'failed', 'completed']) {
      const base = { ...stale, state };
      assert.deepEqual(projectPurchaseView({ ...base, ...extra }, opts), projectPurchaseView(base, opts), state);
      assert.deepEqual(projectPurchaseView({ ...base, ...extra }, { ...opts, reconciliationHold: false }), projectPurchaseView(base, opts), state);
    }
  }
  assert.equal(projectPurchaseView({ ...stale, reconciliation_required: true }, opts).action.kind, 'approval');

  // The tools: link dial off (or the tool's read dial), get_order on a held read answers as it did before the hold.
  const { state, call } = await fixture(t);
  const held = { ...purchase, reconciliation_required: true, retry_allowed: false,
    detail: { id: ap, retry_allowed: false, hosted_url: 'https://partner.example/approve' } };
  const plainAnswer = async () => { state.read = [200, purchase]; return call('get_order', { order_id: pp }); };
  for (const value of ['0', '', 'off']) {
    process.env.AGENT_PURCHASE_LINK_ENABLED = value;
    state.read = [200, held];
    const answer = await call('get_order', { order_id: pp });
    assert.equal(answer.next_action.kind, 'card_binding', value);
    assert.equal(answer.agenpas_url, answer.next_action.action_url);
    assert.equal(answer.reconciliation_required, true); // passed through untouched, not acted on
    assert.equal(answer.detail.hosted_url, 'https://partner.example/approve');
    const plain = await plainAnswer();
    assert.deepEqual(Object.keys(answer.next_action).sort(), Object.keys(plain.next_action).sort());
  }
  process.env.AGENT_PURCHASE_LINK_ENABLED = '1';
  state.read = [200, held];
  const on = await call('get_order', { order_id: pp });
  assert.equal(on.next_action, undefined);
  assert.equal(on.agenpas_url, undefined);
});

// THE SANDBOX RUNS THE LINK LANE ON THE SIMULATED REAP RAIL (mcp-server/src/purchaseLink.js linkRail): only with
// PIVOTA_ENV=sandbox AND AGENT_PURCHASE_LINK_RAIL=reap. Listing asks the page for that rail, prepare accepts only that
// rail's answer, and start names it. Anywhere else the setting changes nothing.
const sandboxReap = { PIVOTA_ENV: 'sandbox', AGENT_PURCHASE_LINK_RAIL: 'reap', AGENPAS_RAILS: 'reap' };

test('sandbox: the link lane lists on the Reap page, prepares and starts on the Reap rail only', async t => {
  const { surface, state, call } = await fixture(t, sandboxReap);
  assert.equal(surface.isCommerceTool('prepare_purchase'), true);
  assert.ok(surface.tools.find(tool => tool.name === 'start_purchase').inputSchema.properties.product_url);
  state.prepare = [200, { selection, execution_rail: 'reap' }];
  const { product_key, variant_key, item_source, ...expected } = selection;
  assert.deepEqual(await call('prepare_purchase', prepare), { selection: expected });
  state.prepare = [200, { selection, execution_rail: 'a2a' }];
  await assert.rejects(call('prepare_purchase', prepare));
  await call('start_purchase', start);
  const created = state.calls.filter(c => c.route === 'create');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].body.payment_preference, { rail: 'reap', source: 'link_policy' });
});

test('outside the sandbox, or without the setting, the link lane stays on the A2A rail', async t => {
  const { m } = await fixture(t);
  const { linkRail } = await import('../mcp-server/src/purchaseLink.js');
  assert.equal(linkRail({ PIVOTA_ENV: 'sandbox', AGENT_PURCHASE_LINK_RAIL: ' REAP ' }), 'reap');
  for (const env of [
    { AGENT_PURCHASE_LINK_RAIL: 'reap' }, { PIVOTA_ENV: 'production', AGENT_PURCHASE_LINK_RAIL: 'reap' },
    { PIVOTA_ENV: 'staging', AGENT_PURCHASE_LINK_RAIL: 'reap' }, { PIVOTA_ENV: 'sandbox' },
    { PIVOTA_ENV: 'sandbox', AGENT_PURCHASE_LINK_RAIL: 'shop_pay' }, {},
  ]) assert.equal(linkRail(env), 'a2a', JSON.stringify(env));
  assert.ok(m);
});

for (const [label, overrides] of [
  ['the setting outside the sandbox', { AGENT_PURCHASE_LINK_RAIL: 'reap', AGENPAS_RAILS: 'reap' }],
  ['the sandbox without the setting', { PIVOTA_ENV: 'sandbox', AGENPAS_RAILS: 'reap' }],
]) {
  test(`${label}: a Reap-only page unlists URL purchases, a Reap prepare answer is refused and starts name A2A`, async t => {
    const { surface, state, call } = await fixture(t, overrides);
    assert.equal(surface.isCommerceTool('prepare_purchase'), false);
    state.prepare = [200, { selection, execution_rail: 'reap' }];
    await assert.rejects(surface.callTool('prepare_purchase', prepare, session));
    await call('start_purchase', start);
    const created = state.calls.filter(c => c.route === 'create');
    assert.deepEqual(created[0].body.payment_preference, { rail: 'a2a', source: 'link_policy' });
  });
}

test('native discovery can succeed while OAuth alone cannot prepare or start', async t => {
  const { state, surface } = await fixture(t);
  const rpc = await nativeAdapter(surface);
  const context = { user_ref: 'user_a', acp_session_id: 'session_a', identity_source: 'mcp_oauth' };
  state.auth = { Authorization: 'Bearer fixture' };
  const tools = await rpc(null, null, context);
  assert.ok(tools.find(tool => tool.name === 'prepare_purchase'));
  const schema = tools.find(tool => tool.name === 'start_purchase').inputSchema;
  assert.match(schema.properties.consent_version.description, /verified record/);
  for (const [name, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
    const denial = (await rpc(name, args, context)).error;
    assert.equal(denial.code, 'USER_AUTH_REQUIRED');
    assert.match(denial.message, /no verified purchase partner/);
    assert.equal((await rpc(name, args, { ...session, user_ref: '' })).error.code, 'USER_AUTH_REQUIRED');
    assert.equal((await rpc(name, args, { ...session, acp_session_id: '' })).error.code, 'USER_AUTH_REQUIRED');
    assert.equal((await rpc(name, args, { ...context, agent_id: "partner_a" })).error.detail.reason, "agent_api_key_required");
  }
  assert.equal(state.calls.length, 0);
});

const policyIdentity = { getToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln' };
// The guest-browser lane's gateway half (src/config/agenpazGuestBrowserGateway.js), off by default.
const GUEST_FLAG = 'AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED';
const GUEST_ON = { [GUEST_FLAG]: '1' };
const policyHeader = 'X-Pivota-AgenPaz-Policy';
const compatibilityHeader = 'X-Pivota-Checkout-Compatibility';
const compatibility = {
  native_evidence: 'shopify', ucp_catalog: 'match', ucp_checkout: 'advertised',
  guest_checkout: 'unverified', payment: 'unverified',
};

test('signed exact partner and hosted previews negotiate bounded evidence without changing the offer', async t => {
  const { state, surface } = await fixture(t, GUEST_ON, policyIdentity);
  const rpc = await nativeAdapter(surface);
  const promotion = require('../contracts/agenpaz-promotion-v1.json');
  const live = { ...selection, product_key: 'shopify_live:v1:sf.123:456' };
  for (const hosted of [false, true]) {
    const context = { ...session, hosted_purchase: hosted };
    const tool = (await rpc(null, {}, context)).find(item => item.name === 'prepare_purchase');
    assert.match(tool.description, /checkout_compatibility is advisory/);
    assert.ok(tool.description.length <= 1024);
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    const terms = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: 'offer-v1' } : {};
    const fields = { selection: live, execution_rail: 'a2a', promotion, cart_check: { status: 'not_checked' }, ...terms };
    const ask = async body => {
      state.prepare = [200, body];
      const before = state.calls.length;
      const answer = await rpc('prepare_purchase', prepare, context);
      assert.equal(state.calls.length, before + 1);
      assert.equal(state.calls.at(-1).headers[compatibilityHeader], 'v2');
      assert.equal(state.calls.at(-1).headers[policyHeader], 'guest-browser-v5');
      return answer;
    };
    const original = await ask(fields);
    assert.equal(original.selection.unit_price_minor, 1234);
    assert.equal(original.consent_version, terms.consent_version);
    assert.equal(original.checkout_compatibility, undefined);
    for (const checkout_compatibility of [compatibility, { ...compatibility, ucp_catalog: 'conflict' },
      { ...compatibility, ucp_catalog: 'unverified', ucp_checkout: 'profile_only' },
      { ...compatibility, ucp_catalog: 'unverified', ucp_checkout: 'unverified' },
      { ...compatibility, ucp_catalog: 'not_checked', ucp_checkout: 'not_checked' }]) {
      assert.deepEqual(await ask({ ...fields, checkout_compatibility }), { ...original, checkout_compatibility });
    }
    for (const invalid of [null, [], 'PRIVATE', {}, { ...compatibility, ucp_catalog: 'not_checked' },
      { ...compatibility, ucp_checkout: 'profile_only' },
      { ...compatibility, ucp_checkout: 'not_checked' }, { ...compatibility, guest_checkout: 'verified' },
      { ...compatibility, payment: true }, { ...compatibility, ucp_catalog: 'approved' },
      { ...compatibility, ucp_checkout: 'https://PRIVATE.example/' }, { ...compatibility, extra: 'PRIVATE' },
      { ...compatibility, payment: undefined }, { ...compatibility, native_evidence: 'woocommerce' }]) {
      assert.deepEqual(await ask({ ...fields, checkout_compatibility: invalid }), original);
    }
    assert.deepEqual(await ask({ ...fields, selection, checkout_compatibility: compatibility }), original);
    for (const product_key of ['shopify_live:v1:sf.', 'shopify_live:v1:sf.12:3-extra']) {
      assert.deepEqual(await ask({ ...fields, selection: { ...live, product_key },
        checkout_compatibility: compatibility }), original);
    }
    for (const violation of [{ extra: 'PRIVATE' }, { execution_rail: 'reap' },
      { selection: { ...live, variant_id: '222' } }, { selection: { ...live, checkout_compatibility: compatibility } }]) {
      assert.ok((await ask({ ...fields, checkout_compatibility: compatibility, ...violation })).error);
    }
    const before = state.calls.length;
    for (const [name, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
      assert.ok((await rpc(name, { ...args, checkout_compatibility: compatibility }, context)).error);
    }
    assert.equal(state.calls.length, before);
  }
  assert.ok(state.calls.every(c => c.route === 'prepare' && !Object.hasOwn(c.body, 'checkout_compatibility')));
  assert.doesNotMatch(JSON.stringify(state.logs), /PRIVATE|checkout_compatibility|native_evidence/);
});

test('storefront evidence describes the verified path and never leaks the store binding', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  const product_url = 'https://shop.example/product/item';
  for (const [platform, native_evidence] of Object.entries({
    woocommerce: 'woocommerce', bigcommerce: 'bigcommerce', structured: 'structured',
    formget: 'form', formpost: 'form', browserlink: 'browser', browsersession: 'browser',
  })) {
    const product_key = 'storefront_live:v1:' + platform + '.' + 'a'.repeat(64) + ':111';
    const checkout_compatibility = { ...compatibility, native_evidence, ucp_catalog: 'unverified' };
    state.prepare = [200, { selection: { ...selection, product_key }, execution_rail: 'a2a', checkout_compatibility }];
    const answer = await call('prepare_purchase', { ...prepare, product_url });
    assert.deepEqual(answer.checkout_compatibility, checkout_compatibility);
    assert.ok(!JSON.stringify(answer).includes(product_key));
    state.prepare[1].selection.product_key = product_key.replace(':111', ':222');
    assert.equal((await call('prepare_purchase', { ...prepare, product_url })).checkout_compatibility, undefined);
    state.prepare[1].selection.product_key = product_key;
    state.prepare[1].checkout_compatibility = compatibility;
    assert.equal((await call('prepare_purchase', { ...prepare, product_url })).checkout_compatibility, undefined);
  }
});

test('compatibility is requested only on signed, exact, one-unit guest previews outside sandbox', async () => {
  const calls = [];
  const { variant_id, ...base } = { ...prepare, item_source: 'cart_link', product_url: pdp };
  const exact = { ...base, variant_id };
  for (const [env, gatewayIdentity, expected] of [[GUEST_ON, policyIdentity, 'v2'], [GUEST_ON, undefined],
    [{}, policyIdentity], [{ ...GUEST_ON, PIVOTA_ENV: 'sandbox' }, policyIdentity]]) {
    const client = createAgentPurchaseCreateClient({ baseUrl, env, gatewayIdentity,
      authHeaders: () => ({ ...auth, [compatibilityHeader]: 'untrusted' }),
      fetchImpl: async (_url, request) => {
        calls.push(request.headers[compatibilityHeader]);
        return { status: 409, text: async () => JSON.stringify({ detail: { error: 'seller_excluded' },
          checkout_compatibility: compatibility }) };
      } });
    const result = await client.preparePurchase(exact);
    assert.equal(result.code, 'seller_excluded');
    assert.equal(result.checkout_compatibility, undefined);
    assert.equal(calls.pop(), expected);
    for (const body of [base, { ...exact, quantity: 2 }, { ...exact, purpose: 'product_read' },
      { ...exact, product_key: 'catalog' }]) {
      await client.preparePurchase(body);
      assert.equal(calls.pop(), undefined);
    }
  }
});

test('partner JWT link preview and start negotiate the same policy without a catalog lookup or client flag', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  await call('prepare_purchase', prepare);
  await call('start_purchase', start);
  assert.equal(state.reads, 0);
  assert.deepEqual(state.calls.map(c => c.headers[policyHeader]), ['guest-browser-v5', 'guest-browser-v5', undefined]);
  assert.deepEqual(state.calls.map(c => c.headers[compatibilityHeader]), ['v2', undefined, undefined]);
  for (const { headers } of state.calls) {
    assert.equal(headers['X-Agent-User-JWT'], auth['X-Agent-User-JWT']);
    assert.equal(headers['X-Pivota-Purchase-OAuth'], undefined);
  }
});

test('scoped OAuth prepare, pending start and owner read use only the bound purchase credentials', async t => {
  const bridge = require('../src/services/mcpPurchaseIdentity');
  const { state, surface } = await fixture(t, GUEST_ON, policyIdentity);
  const rpc = await nativeAdapter(surface);
  const env = { MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_AGENT_KEY: 'dedicated',
    MCP_AGENT_ROLLOUT_JSON: '[["partner_a","chatgpt","pilot",30]]',
    MCP_PILOT_BUYERS_JSON: JSON.stringify([[require('node:crypto').createHash('sha256')
      .update(JSON.stringify(['buyer-v1','partner_a','https://auth.example','client','alice'])).digest('hex'), Math.floor(Date.now() / 1000) - 30, Math.floor(Date.now() / 1000) + 3600, true]]),
    MCP_PURCHASE_CLIENT_ID: 'client', MCP_PURCHASE_AGENT_ID: 'partner_a',
    MCP_PURCHASE_ISSUER: 'https://auth.example', MCP_PURCHASE_RESOURCE: 'https://commerce.example/mcp' };
  const claims = { iss: env.MCP_PURCHASE_ISSUER, aud: env.MCP_PURCHASE_RESOURCE, client_id: 'client',
    token_type: 'access', scope: 'pivota.checkout', jti: 'nonce', sub: 'alice' };
  const request = (name, args, changes = {}) => ({
    door: 'mcp', session: { user_ref: 'user_a', identity_source: 'mcp_oauth' },
    outcome: { mode: 'oauth', claims: { ...claims, ...changes } },
    req: { headers: { authorization: 'Bearer fixture-token' },
      body: { method: 'tools/call', params: { name, arguments: args } } },
  });
  Object.defineProperty(state, 'auth', { get: () => bridge.purchaseHeaders(() => ({})) });
  const call = (name, args) => bridge.withPurchaseIdentity(request(name, args), ctx => rpc(name, args, ctx), env);
  Object.assign(state.prepare[1], { consent_mode: 'hosted', consent_required: true, consent_version: 'offered-v1' });
  const product_url = 'https://www.shop.example/products/item';
  state.prepare[1].selection = { ...selection, merchant_domain: 'www.shop.example', variants: [
    { variant_id: '111', variant_title: 'Small', options: [], unit_price_minor: 1234, currency: 'USD', available: true },
  ] };
  const result = await call('prepare_purchase', { ...prepare, product_url });
  assert.equal(result.selection.merchant_domain, 'www.shop.example');
  assert.equal(result.selection.variants, undefined);
  assert.equal(result.consent_version, 'offered-v1');
  assert.equal(result.consent_required, true);
  assert.equal(result.selection.unit_price_minor, 1234);
  state.read = [200, { ...purchase, state: 'routing', rail_state: 'opened', next_action: null,
    detail: { state: 'opened', id: ap, merchant_domain: link.merchant_domain, quantity: 1 } }];
  const first = await call('start_purchase', { ...start, product_url, merchant_domain: result.selection.merchant_domain,
    consent_version: result.consent_version });
  for (const c of state.calls.slice(0, 2)) {
    assert.equal(c.body.product_url, product_url);
    assert.equal(c.body.merchant_domain, 'shop.example');
  }
  const url = new URL(first.agenpas_url);
  const { readPreviewCard } = require('../src/agenpas/preview');
  assert.equal(readPreviewCard({ token: url.searchParams.get('preview'), purchaseId: pp,
    aud: url.origin, secret: flags.AGENPAS_LINK_SECRET }).step, 'pay');
  assert.deepEqual(state.calls.map(c => c.route), ['prepare', 'create', 'read']);
  assert.deepEqual(state.calls.map(c => c.headers[policyHeader]), ['guest-browser-v5', 'guest-browser-v5', undefined]);
  for (const { headers } of state.calls) {
    assert.equal(headers['X-API-Key'], 'dedicated');
    assert.equal(headers['X-Pivota-Purchase-OAuth'], 'fixture-token');
    assert.equal(headers['X-Agent-User-JWT'], undefined);
  }
  assert.deepEqual(state.auth, {});
  delete state.prepare[1].consent_version;
  assert.equal((await call('prepare_purchase', { ...prepare, product_url })).error.code, 'MERCHANT_UNAVAILABLE');
  for (const change of [{ sub: 'mcpguest_1' }, { client_id: 'other' }, { iss: 'other' },
    { aud: 'other' }, { scope: 'pivota.account' }, { jti: '' }]) {
    bridge.withPurchaseIdentity(request('prepare_purchase', prepare, change), ctx => {
      assert.equal(ctx.agent_id, undefined);
      assert.deepEqual(state.auth, {});
    }, env);
  }
  for (const input of [request('start_purchase', {}), request('create_checkout_session', {}),
    { ...request('prepare_purchase', prepare), door: 'ucp_mcp' }]) {
    bridge.withPurchaseIdentity(input, () => assert.deepEqual(state.auth, {}), env);
  }
});

test('registered purchase client sees the complete flat URL contract without changing other MCP listings', async t => {
  const { purchaseClientTools } = require('../src/services/mcpPurchaseIdentity');
  const { state, surface } = await fixture(t, collectFlags);
  const rpc = await nativeAdapter(surface);
  const out = { status: 200, body: { id: 42, result: { tools: await rpc() } } };
  const original = structuredClone(out);
  const env = { MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_CLIENT_ID: 'registered',
    MCP_PURCHASE_ISSUER: 'https://issuer.test', MCP_PURCHASE_RESOURCE: 'https://commerce.test/mcp' };
  const claims = { client_id: 'registered', iss: env.MCP_PURCHASE_ISSUER, aud: env.MCP_PURCHASE_RESOURCE };
  const context = { req: {}, door: 'mcp', outcome: { mode: 'oauth', claims } };
  const listed = purchaseClientTools(out, context, env);
  const schema = listed.body.result.tools.find(tool => tool.name === 'start_purchase').inputSchema;
  assert.equal(schema.oneOf, undefined);
  // The buyer page collects the address (collectFlags), so the address is one of two ways and the form is the other.
  assert.deepEqual(Object.keys(schema.properties).sort(), [...Object.keys(start), 'collect_shipping'].sort());
  assert.deepEqual(schema.required.slice().sort(), Object.keys(withoutContact).sort());
  assert.ok(schema.properties.shipping_address.properties.address_line2);
  const Ajv = require('ajv');
  const valid = new Ajv({ strict: false }).compile(schema);
  assert.ok(valid(start), JSON.stringify(valid.errors));
  assert.ok(valid(hostedStart), JSON.stringify(valid.errors));
  assert.match(schema.properties.customer_email.description, /verified credential/);
  for (const field of schema.required) {
    const incomplete = { ...start };
    delete incomplete[field];
    assert.equal(valid(incomplete), false, field);
  }
  for (const change of [{ merchant_id: 'm' }, { product_id: 'p' }, { payment_preference: {} },
    { collect_shipping: 'true' }, { expected_currency: 'CAD' }, { shipping_address: { ...start.shipping_address, country: 'CA' } }]) {
    assert.equal(valid({ ...start, ...change }), false);
  }
  // Without the page's form the listing is the full address alone, as before.
  const noForm = structuredClone(out);
  const { withProductLinks } = await import('../mcp-server/src/purchaseLink.js');
  const { START_PURCHASE_TOOL_DEFINITION } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  noForm.body.result.tools = noForm.body.result.tools.map(tool => tool.name === 'start_purchase'
    ? withProductLinks(START_PURCHASE_TOOL_DEFINITION) : tool);
  const full = purchaseClientTools(noForm, context, env).body.result.tools.find(tool => tool.name === 'start_purchase');
  assert.deepEqual(Object.keys(full.inputSchema.properties).sort(), Object.keys(start).sort());
  assert.ok(full.inputSchema.required.includes('shipping_address'));
  assert.doesNotMatch(full.description, /collect_shipping/);
  for (const change of [{ client_id: 'other' }, { iss: 'other' }, { aud: 'other' }]) {
    assert.equal(purchaseClientTools(out, { ...context, outcome: { mode: 'oauth', claims: { ...claims, ...change } } }, env), out);
  }
  for (const change of [{ req: { syntheticCaller: {} } }, { door: 'ucp_mcp' }, { outcome: { mode: 'api_key', claims } }]) {
    assert.equal(purchaseClientTools(out, { ...context, ...change }, env), out);
  }
  assert.equal(purchaseClientTools(out, context, { ...env, MCP_PURCHASE_OAUTH_ENABLED: '0' }), out);
  assert.deepEqual(out, original);
  assert.equal(state.calls.length, 0);
});

test('approved storefront link previews and starts keep the exact URL and policy without a catalog call', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const paths = ['/products/user-manual-kit', '/products/profile-sneaker', '/en-us/collections/shoes/products/profile-sneaker/',
    '/product/fresh-shade/', '/fresh-shade/', '/item/shade', '/shop/shade.html', '/p/111',
    '/catalog/product/fresh-shade.html', '/shade/p', '/shop/beauty/serum', '/beauty/serum.html'];
  for (const path of paths) {
    const product_url = 'https://shop.example' + path;
    await call('prepare_purchase', { ...prepare, product_url });
    await call('start_purchase', { ...start, product_url });
    const [preview, create] = state.calls.slice(-3);
    for (const req of [preview, create]) {
      assert.equal(req.headers[policyHeader], 'guest-browser-v5');
      assert.equal(req.body.product_url, product_url);
      assert.equal(req.body.variant_id, '111');
    }
  }
  assert.equal(state.reads, 0);
  for (const path of ['/checkout-link/', '/wp-admin/product/test', '/cart.php?action=buy', '/logout-user/', '/item/checkout', '/shop/login-user', '/p/checkout.html',
    '/p', '/shop/cart/add', '/cart/add.html', '/shop/add-to-cart/111', '/login/p', '/shop/payment_foo',
    '/product/simple/?add-to-cart=123', '/product/simple/?attribute_color=blue']) {
    assert.equal((await error('prepare_purchase', { ...prepare, product_url: 'https://shop.example' + path })).code,
      'INVALID_ARGUMENTS');
  }
  for (const key of ['cookies', 'browser_session', 'session_id', 'checkout_url', 'javascript', 'guestCartReceipt']) {
    for (const [tool, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
      assert.equal((await error(tool, { ...args, [key]: 'untrusted' })).code, 'INVALID_ARGUMENTS');
    }
  }
  assert.equal(state.calls.length, paths.length * 3);
});

test('Shopify handle prefixes do not open reserved endpoints, other storefronts or nonnumeric variants', async t => {
  const { state, error } = await fixture(t, GUEST_ON, policyIdentity);
  for (const [tool, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
    for (const path of ['/products/user', '/products/Profile/', '/products/cart-add', '/products/checkout-now',
      '/products/add_to_cart', '/session/products/item', '/collections/profile/products/item',
      '/shop/profile-sneaker', '/item/user-manual-kit', '/products/user-manual-kit/checkout']) {
      assert.equal((await error(tool, { ...args, product_url: 'https://shop.example' + path })).code,
        'INVALID_ARGUMENTS', path);
    }
    assert.equal((await error(tool, { ...args, product_url: 'https://shop.example/products/user-manual-kit',
      variant_id: 'SKU-11' })).code, 'INVALID_ARGUMENTS');
  }
  assert.equal(state.calls.length + state.reads, 0);
});

test('www-folded host match: bare or www seller x bare or www page, for every path kind; foreign and www.www hosts refused', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const kinds = { shopify: '/products/item', woo: '/product/fresh-shade/', single: '/fresh-shade/', structured: '/shop/beauty/serum' };
  let previews = 0;
  for (const [kind, p] of Object.entries(kinds)) {
    for (const seller of ['shop.example', 'www.shop.example']) {
      for (const pageHost of ['shop.example', 'www.shop.example']) {
        const product_url = 'https://' + pageHost + p;
        const named = kind === 'shopify' ? 'shop.example' : pageHost;
        // Older responses use the request merchant. Dynamic page-host responses are exercised separately.
        state.prepare = [200, { selection: { ...selection, merchant_domain: named }, execution_rail: 'a2a' }];
        await call('prepare_purchase', { ...prepare, merchant_domain: seller, product_url });
        previews++;
        const sent = state.calls.at(-1);
        assert.equal(sent.route, 'prepare', `${kind} ${seller} ${pageHost}`);
        assert.equal(sent.body.product_url, product_url, `${kind} ${seller} ${pageHost}`);
        // Shopify keeps the folded seller; a page-read store is named by the host its page is served from,
        // because the backend reads and binds exactly https://<merchant_domain><path>.
        assert.equal(sent.body.merchant_domain, named, `${kind} ${seller} ${pageHost}`);
      }
      for (const pageHost of ['other.example', 'shop.example.other.example', 'www.www.shop.example', 'wwwshop.example']) {
        assert.equal((await error('prepare_purchase', { ...prepare, merchant_domain: seller, product_url: 'https://' + pageHost + p })).code,
          'INVALID_ARGUMENTS', `${kind} ${seller} ${pageHost}`);
      }
    }
    for (const pageHost of ['shop.example', 'www.shop.example', 'www.www.shop.example']) {
      assert.equal((await error('prepare_purchase', { ...prepare, merchant_domain: 'www.www.shop.example', product_url: 'https://' + pageHost + p })).code,
        'INVALID_ARGUMENTS', `${kind} www.www seller ${pageHost}`);
    }
  }
  assert.equal(state.calls.length, previews);
});

// prepare_purchase and start_purchase's link fields exactly as tools/list served them at c22ebae81 (before the
// guest-browser lane), captured from that commit's real surface with this file's flags. Compared as JSON text,
// so key order and every character count.
const PRE_LANE_PREPARE = {"name": "prepare_purchase", "description": "Check one known US storefront URL and variant for the signed-in buyer. Returns the selected item and unit price in USD cents, before tax and shipping. No order, charge, reservation or locked price. Confirm the item with the buyer before start_purchase. For hosted consent, pass the returned consent_version unchanged. Only the buyer can accept terms on AgenPas.", "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}, "inputSchema": {"type": "object", "additionalProperties": false, "required": ["merchant_domain", "product_url", "variant_id", "quantity", "market_country"], "properties": {"merchant_domain": {"type": "string", "description": "The seller's storefront host, without scheme or path."}, "product_url": {"type": "string", "maxLength": 2048, "description": "HTTPS Shopify product page on that host. Include the exact variant_id separately. Never send a checkout link."}, "variant_id": {"type": "string", "pattern": "^[1-9][0-9]{0,19}$"}, "quantity": {"type": "integer", "minimum": 1, "maximum": 10}, "market_country": {"type": "string", "const": "US"}}}};
const PRE_LANE_LINK_FIELDS = {"merchant_domain": {"type": "string", "description": "The seller's storefront host, without scheme or path."}, "product_url": {"type": "string", "maxLength": 2048, "description": "HTTPS Shopify product page on that host. Include the exact variant_id separately. Never send a checkout link."}};
const STOREFRONT_PATHS = ['/product/fresh-shade/', '/fresh-shade/', '/shop/beauty/serum', '/item/shade', '/shop/shade.html'];

test('guest-browser gateway flag off (unset, 0, false, empty, other words): tools/list, the link gate and the purchase hop are the pre-lane ones', async t => {
  for (const value of [undefined, '0', 'false', '', 'enabled', 'off']) {
    const label = String(value);
    const { surface, state, call, error } = await fixture(t, { ...collectFlags, [GUEST_FLAG]: '' }, policyIdentity);
    if (value === undefined) delete process.env[GUEST_FLAG];
    else process.env[GUEST_FLAG] = value;
    // 1. Listing: prepare_purchase whole, start_purchase's link fields, with and without hosted shipping.
    const listed = name => surface.tools.find(tool => tool.name === name);
    // The approved safety sentence is the only change to the pre-lane listing.
    assert.equal(JSON.stringify(listed('prepare_purchase')), JSON.stringify({
      ...PRE_LANE_PREPARE, description: PRE_LANE_PREPARE.description +
        ' Never call start_purchase without a verified selection. If rate_limited, wait retry_after_seconds before rechecking.',
    }), label);
    const fields = () => { const p = listed('start_purchase').inputSchema.properties; return { merchant_domain: p.merchant_domain, product_url: p.product_url }; };
    assert.equal(listed('start_purchase').inputSchema.properties.collect_shipping?.type, 'boolean', label);
    assert.equal(JSON.stringify(fields()), JSON.stringify(PRE_LANE_LINK_FIELDS), label);
    process.env.AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED = '0';
    assert.equal(listed('start_purchase').inputSchema.properties.collect_shipping, undefined, label);
    assert.equal(JSON.stringify(fields()), JSON.stringify(PRE_LANE_LINK_FIELDS), label);
    process.env.AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED = '1';
    // 2. Link gate: Shopify product paths only, forwarded as before (www page host on a bare seller included).
    await call('prepare_purchase', prepare);
    assert.deepEqual(state.calls.at(-1).body, { merchant_domain: 'shop.example', product_url: pdp, variant_id: '111',
      item_source: 'cart_link', quantity: 1, market_country: 'US' }, label);
    await call('prepare_purchase', { ...prepare, product_url: 'https://www.shop.example/products/item' });
    assert.equal(state.calls.at(-1).body.product_url, 'https://www.shop.example/products/item', label);
    await call('start_purchase', start);
    const before = state.calls.length;
    for (const path of STOREFRONT_PATHS) {
      assert.equal((await error('prepare_purchase', { ...prepare, product_url: 'https://shop.example' + path })).code, 'INVALID_ARGUMENTS', label + path);
      assert.equal((await error('start_purchase', { ...start, product_url: 'https://shop.example' + path })).code, 'INVALID_ARGUMENTS', label + path);
    }
    assert.equal(state.calls.length, before, label);
    // 3. No policy header on any hop.
    for (const { headers } of state.calls) assert.equal(headers['X-Pivota-AgenPaz-Policy'], undefined, label);
  }
});

test('guest-browser gateway flag on (1, true, on, yes, any case): the lane wording, storefront links and the policy header', async t => {
  for (const value of ['1', 'true', 'on', 'yes', ' TRUE ']) {
    const { surface, state, call } = await fixture(t, { ...collectFlags, [GUEST_FLAG]: value }, policyIdentity);
    const listed = name => surface.tools.find(tool => tool.name === name);
    const tool = listed('prepare_purchase');
    assert.notEqual(tool.description, PRE_LANE_PREPARE.description, value);
    assert.match(tool.description, /Guest checkout and card acceptance are verified later\./);
    assert.deepEqual(tool.annotations, { ...PRE_LANE_PREPARE.annotations, openWorldHint: true });
    assert.match(tool.inputSchema.properties.product_url.description, /^Canonical HTTPS storefront product page\./);
    assert.equal(tool.inputSchema.properties.variant_id.pattern, '^[A-Za-z0-9_-]{1,64}$');
    assert.deepEqual(tool.inputSchema.required, ['product_url']);
    assert.deepEqual(tool.inputSchema.properties.market_country.enum, ['US', 'CA', 'HK', 'JP']);
    for (const hosted of ['1', '0']) {
      process.env.AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED = hosted;
      assert.match(listed('start_purchase').inputSchema.properties.product_url.description, /exact variant_id/);
      assert.deepEqual(listed('start_purchase').inputSchema.properties.variant_id, tool.inputSchema.properties.variant_id, value + hosted);
    }
    for (const path of STOREFRONT_PATHS) {
      await call('prepare_purchase', { ...prepare, product_url: 'https://shop.example' + path });
      assert.equal(state.calls.at(-1).body.product_url, 'https://shop.example' + path, value + path);
      assert.equal(state.calls.at(-1).headers['X-Pivota-AgenPaz-Policy'], 'guest-browser-v5', value + path);
    }
  }
});

test('ChatGPT and partner discovery, witnesses and signed calls retain exact storefront IDs on both operations', async t => {
  const { state, surface } = await fixture(t, { ...collectFlags, ...GUEST_ON }, policyIdentity);
  const { purchaseClientTools } = require('../src/services/mcpPurchaseIdentity');
  const rpc = await nativeAdapter(surface);
  const env = { MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_CLIENT_ID: 'registered',
    MCP_PURCHASE_ISSUER: 'https://issuer.test', MCP_PURCHASE_RESOURCE: 'https://commerce.test/mcp' };
  const claims = { client_id: 'registered', iss: env.MCP_PURCHASE_ISSUER, aud: env.MCP_PURCHASE_RESOURCE };
  const context = { req: {}, door: 'mcp', outcome: { mode: 'oauth', claims } };
  const partner = { body: { result: { tools: await rpc() } } };
  const chatgpt = purchaseClientTools(partner, context, env);
  const Ajv = require('ajv');
  const ajv = new Ajv({ strict: false });
  for (const listing of [partner, chatgpt]) {
    const hosted = listing === chatgpt;
    const ctx = { ...session, hosted_purchase: hosted };
    const schema = name => listing.body.result.tools.find(tool => tool.name === name).inputSchema;
    assert.match(listing.body.result.tools.find(tool => tool.name === 'prepare_purchase').description, /promotions are conditional/);
    const validPrepare = ajv.compile(schema('prepare_purchase'));
    const validStart = ajv.compile(schema('start_purchase'));
    assert.equal(Boolean(schema('start_purchase').oneOf), !hosted);
    const consent = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: start.consent_version } : {};
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    for (const [path, variant_id] of [
      ['/example-item.html', 'SKU-10112'], ['/sample-item.htm', '000716'],
      ['/Example-Item-4', 'ID-Blue-4'], ['/item-category/item-47', 'SKU0047'],
      ['/product-page/item-20', '777777777777720'], ['/product-page/sample-kit', 'ABC00021'],
      ['/product-page/item-22', 'aaaaaaaa-bbbb-4ccc-8ddd-000000000022'], ['/shop/p/sticker', 'SK1000025'],
      ['/a/b/c/d/e/f/pd/Kit', 'a_B-01'], ['/shop/Serum.phtml', 'A'.repeat(64)], ['/product/item/', 'aB-21'],
    ]) {
      const product_url = 'https://www.shop.example' + path;
      const pre = { ...prepare, product_url, variant_id };
      const buy = { ...start, product_url, variant_id };
      assert.ok(validPrepare(pre), JSON.stringify(validPrepare.errors));
      assert.ok(validStart(buy), JSON.stringify(validStart.errors));
      state.prepare = [200, { selection: { ...selection, merchant_domain: 'www.shop.example', variant_id },
        execution_rail: 'a2a', ...consent }];
      const preview = await rpc('prepare_purchase', pre, ctx);
      assert.equal(preview.selection.variant_id, variant_id);
      assert.equal(preview.consent_version, consent.consent_version);
      assert.equal((await rpc('start_purchase', buy, ctx)).order_id, pp);
      for (const req of state.calls.slice(-3, -1)) {
        assert.equal(req.headers[policyHeader], 'guest-browser-v5');
        assert.equal(req.body.merchant_domain, 'www.shop.example');
        assert.equal(req.body.product_url, product_url);
        assert.equal(req.body.variant_id, variant_id);
      }
    }
    assert.equal(validPrepare({ ...prepare, variant_id: 'x'.repeat(65) }), false);
    assert.equal(validStart({ ...start, variant_id: 'x/other' }), false);
  }
  assert.equal(state.reads, 0);
});

test('guest storefront expansion keeps unsafe paths, mixed IDs and nonnumeric native selectors out', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const product_url = 'https://shop.example/product-page/test';
  for (const [name, base] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
    for (const variant_id of [null, 12, [], '0', '_-00', ' leading', 'a.b', 'a/b', 'x\n', 'a'.repeat(65)]) {
      assert.equal((await error(name, { ...base, product_url, variant_id })).code, 'INVALID_ARGUMENTS');
    }
    for (const path of ['/products/Simple', '/products/simple/', '/products/-simple', '/products/simple-',
      '/products/simple?variant=Sku-1', '/products/simple#variant=Sku-1', '/products/simple?country=CA',
      '/collections/face/products/simple', '/en-us/products/sku', '/products/sku/other', '/p/../item', '/p/%2F',
      '/shop/GraphQL', '/session/item/x', '/product-page/ADD_TO_CART', '/profile/sku/1', '/item/login.htm',
      '/art-tools/Checkout-Now', '/admin-tools/Mixed-Case', '/delete-item/Gift-Box', '/sign-in/Some-Product',
      '/art-tools/Mixed-Case?token=x', '/Art-Tools/%2FBrush-Kit', '/art-tools/brush-kits/Big-Blue',
      '/catalog/PaymentS', '/product-page/x?variant=other', '/dp/name?token=x', '/listing/x#auth',
      '/user/pd/a', '/catalog/a/b/c/d/e/f/g/h', '/goods/' + 'x'.repeat(194)]) {
      assert.equal((await error(name, { ...base, product_url: 'https://shop.example' + path, variant_id: 'Sku-1' })).code,
        'INVALID_ARGUMENTS', path);
    }
    assert.equal((await error(name, { ...base, product_url, quantity: 2 })).code, 'INVALID_ARGUMENTS');
  }
  const { product_url: _, merchant_domain: __, ...catalog } = start;
  assert.equal((await error('start_purchase', { ...catalog, merchant_id: 'store', product_id: 'kit', variant_id: 'Sku-1' })).code,
    'INVALID_ARGUMENTS');
  assert.equal(state.calls.length + state.reads, 0);
  for (const path of ['pd', 'DP', 'listing', 'buy', 'sku', 'product-detail', 'goods', 'catalog']) {
    await call('prepare_purchase', { ...prepare, product_url: 'https://shop.example/' + path + '/test' });
  }
  for (const [sent, returned] of [['AbCd', 'abcd'], ['000716', '135']]) {
    state.prepare = [200, { selection: { ...selection, variant_id: returned }, execution_rail: 'a2a' }];
    assert.equal((await error('prepare_purchase', { ...prepare, product_url, variant_id: sent })).code, 'MERCHANT_UNAVAILABLE');
  }
});

test('bare shared product routes preserve page SKUs only on an exact US purchase link', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'www.shop.example', product_url = 'https://' + merchant_domain + '/products/sample-item';
  for (const hosted of [false, true]) {
    const ctx = { ...session, hosted_purchase: hosted };
    const consent = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: start.consent_version } : {};
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    for (const variant_id of ['000716', 'SKU-1']) {
      const selector = { product_url, variant_id };
      for (const [name, args] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
        const abroad = name === 'prepare_purchase' ? { market_country: 'CA' }
          : { expected_currency: 'CAD', shipping_address: { ...start.shipping_address, country: 'CA' } };
        const before = state.calls.length;
        for (const change of [{ quantity: 2 }, abroad, { product_url: product_url + '?variant=' + variant_id }]) {
          await error(name, { ...args, ...selector, ...change }, ctx);
        }
        assert.equal(state.calls.length, before);
      }
      const exact = { ...selection, merchant_domain, variant_id, variant_title: null };
      state.prepare = [200, { execution_rail: 'a2a', selection: exact, ...consent }];
      const preview = await call('prepare_purchase', { ...prepare, ...selector }, ctx);
      assert.equal(preview.selection.variant_id, variant_id);
      assert.equal(preview.selection.merchant_domain, merchant_domain);
      await call('start_purchase', { ...start, ...selector, idempotency_key: 'proof-' + hosted + '-' + variant_id }, ctx);
      for (const route of ['prepare', 'create']) {
        const sent = state.calls.filter(c => c.route === route).at(-1);
        assert.equal(sent.headers[policyHeader], 'guest-browser-v5');
        assert.equal(sent.body.merchant_domain, merchant_domain);
        assert.equal(sent.body.variant_id, variant_id);
        assert.equal(sent.body.product_url, product_url);
      }
      state.prepare[1].selection = { ...exact, variants: [{ variant_id: '1', currency: 'USD', options: [],
        available: true, unit_price_minor: 1234, variant_title: null }] };
      await error('prepare_purchase', { ...prepare, ...selector }, ctx);
    }
  }
  process.env[GUEST_FLAG] = '0';
  assert.equal((await error('prepare_purchase', { ...prepare, product_url, variant_id: 'SKU-1' })).code, 'INVALID_ARGUMENTS');
});

test('a Shopify picker never silently becomes a single storefront product', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'www.shop.example', product_url = 'https://' + merchant_domain + '/products/glow';
  const option = { variant_id: 'SKU-1', variant_title: null, available: true, currency: 'USD',
    unit_price_minor: 1234, options: [] };
  const options = { storefront_page: true, merchant_domain, market: 'US', currency: 'USD', quantity: 1,
    product_name: 'Glow', variants: [option] };
  state.prepare = [200, { execution_rail: 'a2a', options }];
  const found = await call('prepare_purchase', { product_url });
  assert.equal(found.status, 'selection_required');
  assert.deepEqual(found.variants, [option]);
  assert.equal(found.selection, undefined);
  assert.equal(found.storefront_page, undefined);
  for (const path of ['/products/Glow', '/products/glow/', '/en-us/products/glow', '/collections/test/products/glow',
    '/collections/test/products/glow?utm_source=x', '/shop/glow']) {
    await error('prepare_purchase', { product_url: 'https://' + merchant_domain + path });
  }
  const { storefront_page, ...untagged } = options;
  for (const reply of [untagged, { ...options, storefront_page: false }, { ...options, merchant_domain: 'shop.example' },
    { ...options, variants: [option, { ...option, variant_id: 'SKU-2' }] },
    { ...options, variants: [{ ...option, variant_title: 'Red' }] },
    { ...options, variants: [{ ...option, options: [{ name: 'Shade', value: 'Red' }] }] }]) {
    state.prepare[1].options = reply;
    await error('prepare_purchase', { product_url });
  }
  state.prepare[1].options = { ...options, market: 'CA', currency: 'CAD', variants: [{ ...option, currency: 'CAD' }] };
  await error('prepare_purchase', { product_url, market_country: 'CA' });
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('only bounded, consistent store check 429s carry retry guidance on a product link', async t => {
  const { state, surface } = await fixture(t, GUEST_ON, policyIdentity);
  const rpc = await nativeAdapter(surface);
  const reason = 'store_check_rate_limited';
  const body = { error: reason, retry_after_seconds: 600 };
  const wrapped = { status: 'error', error: { code: 'RATE_LIMIT_EXCEEDED', message: reason, details: body }, detail: body };
  for (const [name, key, args, unknown] of [['prepare_purchase', 'prepare', prepare, 'MERCHANT_UNAVAILABLE'],
    ['start_purchase', 'create', start, 'CHECKOUT_OUTCOME_UNKNOWN']]) {
    for (const payload of [body, wrapped]) {
      state[key] = [429, payload];
      const before = state.calls.length;
      const { error } = await rpc(name, args);
      assert.equal(error.code, 'STORE_CHECK_RATE_LIMITED');
      assert.equal(error.retriable, true);
      assert.deepEqual(error.detail, { reason, retry_after_seconds: 600, verified: false,
        can_start_purchase: false, suggestion: 'Give me a moment.', next_actions: ['retry_after'] });
      assert.match(error.recovery, /retry_after_seconds/);
      if (key === 'create') assert.match(error.recovery, /get_order.*same idempotency_key/);
      assert.equal(state.calls.length, before + 1);
    }
    for (const reply of [[502, wrapped], [429, { error: reason }], [429, { ...wrapped, status: 'success' }],
      [429, { ...wrapped, detail: { ...body, retry_after_seconds: 1 } }], [429, { ...body, error: 'proxy' }],
      [429, { ...wrapped, error: { ...wrapped.error, message: 'other' } }],
      ...[0, -1, 86401, true, 1.5, '2'].map(retry_after_seconds => [429, { ...body, retry_after_seconds }])]) {
      state[key] = reply;
      const { error } = await rpc(name, args);
      assert.equal(error.code, unknown);
      assert.equal(error.detail?.retry_after_seconds, undefined);
    }
  }
});

test('an option the store does not confirm: start_purchase and the product read say how to list what it sells now', async t => {
  const { state, call, error } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  for (const verification_reason of [undefined, 'variant_mismatch']) {
    const refusal = [409, { detail: { error: 'row_variant_unverified', verification_reason } }];
    state.create = refusal;
    const failure = await error('start_purchase', start);
    assert.match(failure.recovery, /^Check get_order first/);
    assert.match(failure.recovery, /call prepare_purchase again with the same product_url and quantity 1, but without variant_id/);
    assert.equal(failure.detail.refusal_code, 'row_variant_unverified');
    state.prepare = refusal;
    const args = { product_url: pdp, variant_id: 'item-2' };
    assert.match((await call('read_storefront_product', args)).message, /call this tool again without variant_id/);
    assert.doesNotMatch((await call('read_storefront_product', { product_url: pdp })).message ?? '', /again without variant_id/);
  }
  state.prepare = [409, { detail: { error: 'row_variant_unverified', verification_reason: 'store_timeout' } }];
  assert.equal((await call('read_storefront_product', { product_url: pdp, variant_id: 'item-2' })).message, 'The store did not answer in time.');
  // Without the browser gateway the tool needs a variant_id: it is never told to leave it out.
  process.env[Object.keys(GUEST_ON)[0]] = '0';
  state.prepare = [409, { detail: { error: 'row_variant_unverified' } }];
  const plain = await error('prepare_purchase', prepare);
  assert.equal(plain.message, 'This selection could not be verified. Check the product link and variant.');
  assert.doesNotMatch(plain.recovery, /without variant_id/);
});

test('verification reasons survive prepare and start without echoing untrusted backend explanations', async t => {
  const { state, error } = await fixture(t, GUEST_ON, policyIdentity);
  const reason = 'row_variant_unverified';
  for (const [name, key, args] of [['prepare_purchase', 'prepare', prepare], ['start_purchase', 'create', start]]) {
    for (const verification_reason of ['store_timeout', 'store_response_invalid', 'store_response_too_large', 'store_response_stale',
      'product_metadata_invalid', 'product_ambiguous', 'product_url_mismatch', 'variant_mismatch', 'out_of_stock',
      'price_unverified', 'payment_method_unsupported', 'checkout_unverified', 'checkout_disabled']) {
      const detail = { error: reason, verification_reason };
      const wrapped = { status: 'error', error: { code: 'CONFLICT', message: reason, details: detail }, detail };
      for (const payload of [detail, wrapped]) {
        state[key] = [409, payload];
        const failure = await error(name, args);
        assert.equal(failure.code, 'OPERATION_NOT_ALLOWED');
        // The buyer already named the exact item, so prepare never answers that several match it.
        const known = key === 'prepare' && verification_reason === 'product_ambiguous' ? 'checkout_unverified' : verification_reason;
        assert.equal(failure.detail.verification_reason, known);
        assert.equal(failure.detail.verified, false);
        assert.equal(failure.detail.can_start_purchase, false);
        assert.ok(failure.detail.suggestion);
        const actions = failure.detail.next_actions;
        if (known === 'out_of_stock') {
          assert.deepEqual(actions, ['choose_variant', 'find_other_sellers']);
        } else if (['variant_mismatch', 'product_ambiguous', 'product_url_mismatch'].includes(known)) {
          assert.deepEqual(actions, ['choose_variant', 'ask_product_link']);
        } else if (verification_reason.startsWith('store_') || verification_reason === 'price_unverified') {
          assert.deepEqual(actions, ['retry_after', 'find_other_sellers']);
          assert.match(failure.recovery, /at most once/);
        } else {
          assert.deepEqual(actions, ['find_other_sellers', 'buy_on_store_site']);
          assert.match(failure.recovery, /get_offers or get_alternatives/);
        }
        assert.equal(failure.detail.refusal_code ?? failure.detail.reason, reason);
        assert.match(failure.recovery, /prepare_purchase/);
        if (key === 'create') assert.match(failure.recovery, /get_order/);
      }
    }
    for (const verification_reason of ['constructor', 'unknown_detail', 'store_access_denied', { secret: 'private' }, 'https://secret.example/']) {
      state[key] = [409, { error: reason, verification_reason }];
      const failure = await error(name, args);
      assert.equal(failure.detail.verification_reason, undefined);
      assert.equal(failure.detail.suggestion, undefined);
      assert.equal(failure.detail.next_actions, undefined);
      assert.doesNotMatch(JSON.stringify(failure), /secret|private|unknown_detail|constructor|store_access_denied/);
    }
  }
});

test('guest-browser gateway flag: tools/list and the call-time gate read the same value, per call', async t => {
  const { surface, state, call, error } = await fixture(t, { [GUEST_FLAG]: '' }, policyIdentity);
  const woo = { ...prepare, product_url: 'https://shop.example/product/fresh-shade/' };
  for (const value of ['', '0', '1', 'no', 'yes', 'off', 'on', 'false', 'true', '1', '']) {
    process.env[GUEST_FLAG] = value;
    const listed = surface.tools.find(tool => tool.name === 'prepare_purchase');
    const promised = listed.annotations.openWorldHint;
    assert.equal(promised, /storefront product page/.test(listed.inputSchema.properties.product_url.description), value);
    const before = state.calls.length;
    let accepted;
    try { await call('prepare_purchase', woo); accepted = true; } catch { accepted = false; }
    if (!accepted) assert.equal((await error('prepare_purchase', woo)).code, 'INVALID_ARGUMENTS', value);
    assert.equal(accepted, promised, value);
    assert.equal(state.calls.length, before + (accepted ? 1 : 0), value);
    if (accepted) assert.equal(state.calls.at(-1).headers['X-Pivota-AgenPaz-Policy'], 'guest-browser-v5', value);
  }
});

// 2026-12-17 sample. The final column is the original backend refusal, not the MCP result.
// Replay public fields only, with local opaque keys. No store, buyer or purchase calls.
test('sampled storefront previews preserve the dynamic page host and backend refusals', async t => {
  const cases = require('./fixtures/agenpaz-storefront-previews.json');
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  for (const [product_url, variant_id, product_name, variant_title, unit_price_minor, reason] of cases) {
    const merchant_domain = new URL(product_url).hostname;
    const args = { ...prepare, product_url, variant_id, merchant_domain };
    const proof = { ...selection, merchant_domain, variant_id, product_name, variant_title, unit_price_minor };
    state.prepare = reason ? [409, { detail: { error: reason } }] : [200, { selection: proof, execution_rail: 'a2a' }];
    if (reason) {
      assert.equal((await error('prepare_purchase', args)).detail.reason, reason, merchant_domain);
    } else {
      const result = await call('prepare_purchase', args);
      assert.deepEqual(result.selection, { merchant_domain, variant_id, product_name, variant_title,
        unit_price_minor, quantity: 1, currency: 'USD', market: 'US' });
    }
    assert.equal(state.calls.at(-1).body.product_url, product_url);
    assert.equal(state.calls.at(-1).body.merchant_domain, merchant_domain.replace(/^www\./, ''));
  }
  assert.equal(state.calls.length, 14);
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('dynamic Shopify preview only accepts the exact page or the already validated seller', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const www = { ...prepare, product_url: 'https://www.shop.example/products/item' };
  const setHost = merchant_domain => {
    state.prepare = [200, { selection: { ...selection, merchant_domain }, execution_rail: 'a2a' }];
  };
  setHost('www.shop.example');
  const result = await call('prepare_purchase', www);
  assert.equal(result.selection.merchant_domain, 'www.shop.example');
  assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
  for (const host of ['www.www.shop.example', 'checkout.shop.example', 'www.shop.example.other.example', 'other.example']) {
    setHost(host);
    assert.equal((await error('prepare_purchase', www)).code, 'MERCHANT_UNAVAILABLE', host);
  }
  setHost('www.shop.example');
  await call('start_purchase', { ...start, product_url: www.product_url, merchant_domain: result.selection.merchant_domain });
  const created = state.calls.find(c => c.route === 'create').body;
  assert.equal(created.product_url, www.product_url);
  assert.equal(created.merchant_domain, 'shop.example');
  process.env[GUEST_FLAG] = '0';
  assert.equal((await error('prepare_purchase', www)).code, 'MERCHANT_UNAVAILABLE');
});

test('optional live variant list cannot change or replace the selected variant', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const picked = { variant_id: '111', variant_title: 'Small', options: [{ name: 'Size', value: 'S' }],
    currency: 'USD', unit_price_minor: 1234, available: true };
  const another = { ...picked, variant_id: '112', available: false };
  const setList = variants => {
    state.prepare = [200, { selection: { ...selection, variants }, execution_rail: 'a2a' }];
  };
  for (const list of [[picked, another], [another]]) {
    setList(list);
    const result = await call('prepare_purchase', prepare);
    assert.equal(result.selection.variant_id, picked.variant_id);
    assert.equal(result.selection.unit_price_minor, picked.unit_price_minor);
    assert.equal(result.selection.variants, undefined);
  }
  for (const list of [null, {}, [], [null], [picked, picked], [{ ...picked, available: false }],
    [{ ...picked, currency: 'EUR' }], [{ ...picked, unit_price_minor: 1 }], [{ ...picked, options: 'x' }],
    [{ ...picked, invalid: true }], Array.from({ length: 51 }, (_, i) => ({ ...picked, variant_id: String(i + 1) }))]) {
    setList(list);
    assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
  }
  setList([picked]);
  process.env[GUEST_FLAG] = '0';
  assert.equal((await error('prepare_purchase', prepare)).code, 'MERCHANT_UNAVAILABLE');
});

test('URL alone lists options without starting, buyer chooses second variant and rechecks before start', async t => {
  const { call, state, error } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  for (const [market, currency] of Object.entries({ US: 'USD', CA: 'CAD', HK: 'HKD', JP: 'JPY' })) {
    const variants = ['222', '111'].map(variant_id => ({
      variant_id, variant_title: 'Size ' + variant_id, currency, available: true, options: [], unit_price_minor: 1234,
    }));
    state.prepare = [200, { execution_rail: 'a2a', options: {
      merchant_domain: link.merchant_domain, market, currency, product_name: 'Sample', variants, quantity: 1,
    } }];
    const soldOut = variants.map(v => ({ ...v, available: false }));
    const options = state.prepare[1].options;
    options.variants = soldOut;
    assert.equal((await error('prepare_purchase', { product_url: pdp, market_country: market })).code, 'MERCHANT_UNAVAILABLE');
    options.variants = variants;
    const result = await call('prepare_purchase', { product_url: pdp, ...(market === 'US' ? {} : {market_country: market}) });
    assert.equal(result.status, 'selection_required');
    assert.deepEqual(result.variants, variants);
    assert.equal(state.calls.at(-1).headers['X-Pivota-AgenPaz-Policy'], 'guest-browser-v5');
    assert.equal(state.calls.at(-1).body.variant_id, undefined);
    assert.equal(result.selection, undefined);
    state.prepare = [200, { execution_rail: 'a2a', selection: { ...selection, market, currency } }];
    const picked = await call('prepare_purchase', { product_url: pdp, market_country: market, variant_id: result.variants[1].variant_id });
    assert.equal(picked.selection.currency, currency);
    const args = { ...start, product_url: pdp, expected_currency: currency, shipping_address: { ...start.shipping_address, country: market }, idempotency_key: 'url-choice-' + market };
    const count = state.calls.length;
    const { variant_id, ...missing } = args;
    await error('start_purchase', missing);
    await error('start_purchase', { ...args, expected_currency: market === 'US' ? 'CAD' : 'USD' });
    assert.equal(state.calls.length, count);
    await call('start_purchase', args);
    const sent = state.calls.filter(c => c.route === 'create').at(-1);
    assert.equal(sent.body.variant_id, '111');
    assert.equal(sent.headers['X-Pivota-AgenPaz-Policy'], 'guest-browser-v5');
  }
});

test('URL-only preview preserves embedded variant and rejects ambiguous requests before contact', async t => {
  const { call, state, error } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  for (const args of [{ product_url: pdp + '?variant=111&variant=222' },
    { product_url: pdp, merchant_domain: 'other.example' }, {product_url: pdp + '?selling_plan=111'},
    { product_url: pdp, quantity: 2 }, { product_url: pdp, variant_id: null }]) {
    await error('prepare_purchase', args);
  }
  assert.equal(state.calls.length, 0);
  const result = await call('prepare_purchase', { product_url: pdp + '?variant=111&utm_source=test' });
  assert.equal(result.selection.variant_id, '111');
  assert.equal(state.calls[0].body.variant_id, '111');
  assert.equal(state.calls[0].body.product_url, pdp);
  state.prepare = [200, { execution_rail: 'a2a', selection: { ...selection, quantity: 2 } }];
  await call('prepare_purchase', { product_url: pdp + '?variant=111', quantity: 2 });
  assert.equal(state.calls.at(-1).body.quantity, 2);
});

// The links as Shopify's catalog search returns them: always the search tag, and the commission tags when it is signed in.
const SEARCH_TAGS = ['_gsid=Ab1-x&utm_source=shopify&utm_medium=catalog', 'shcgid=01cat&shclid=c-9_x.y~z', '_gsid=Ab1&shcgid=01cat&shclid=c-9&utm_source=shopify'];

for (const guest of ['0', '1']) {
  test('a link from Shopify\'s catalog search is checked and bought as the same link without its tags, lane ' + guest, async t => {
    const { call, state, error } = await fixture(t, { [GUEST_FLAG]: guest }, policyIdentity);
    const sent = async (name, args) => {
      const before = state.calls.length;
      await call(name, args);
      return state.calls.slice(before).filter(c => c.body).map(c => c.body);
    };
    for (const [name, base] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
      const plain = await sent(name, { ...base, product_url: pdp + '?variant=111' });
      assert.equal(plain[0].product_url, pdp);
      for (const tags of SEARCH_TAGS) {
        assert.deepEqual(await sent(name, { ...base, product_url: pdp + '?variant=111&' + tags }), plain, name + tags);
        assert.deepEqual(await sent(name, { ...base, product_url: pdp + '?' + tags }), plain, name + tags);
      }
      const count = state.calls.length;
      for (const query of ['variant=112&' + SEARCH_TAGS[0], SEARCH_TAGS[1] + '&color=red', 'SHCLID=a', '%73hcgid=a', 'shclid=a;variant=112']) {
        assert.equal((await error(name, { ...base, product_url: pdp + '?' + query })).code, 'INVALID_ARGUMENTS', query);
      }
      assert.equal(state.calls.length, count, 'refused before contact');
    }
  });
}

test('the search tags are Shopify\'s: a page on any other path keeps refusing them', async t => {
  const { state, error } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  for (const path of ['/product-page/seed-tray', '/products/simple']) for (const tags of SEARCH_TAGS) {
    const product_url = 'https://shop.example' + path + '?' + tags;
    for (const [name, base] of [['prepare_purchase', prepare], ['start_purchase', start]]) {
      assert.equal((await error(name, { ...base, product_url, variant_id: 'Sku-1' })).code, 'INVALID_ARGUMENTS', product_url);
    }
  }
  assert.equal(state.calls.length, 0);
});

test('a tagged link that names its option needs no variant_id, and one that names none lists the options', async t => {
  const { call, state } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  for (const tags of SEARCH_TAGS) {
    assert.equal((await call('prepare_purchase', { product_url: pdp + '?variant=111&' + tags })).selection.variant_id, '111');
    assert.equal(state.calls.at(-1).body.product_url, pdp);
  }
  const option = { variant_id: '111', variant_title: 'Small', available: true, currency: 'USD', unit_price_minor: 1234, options: [{ name: 'Size', value: 'Small' }] };
  state.prepare = [200, { execution_rail: 'a2a', options: { merchant_domain: link.merchant_domain, market: 'US', currency: 'USD', quantity: 1,
    product_name: 'Sample', variants: [option, { ...option, variant_id: '112', variant_title: 'Large' }] } }];
  for (const tags of SEARCH_TAGS) {
    const found = await call('prepare_purchase', { product_url: pdp + '?' + tags });
    assert.equal(found.status, 'selection_required');
    assert.equal(found.product_url, pdp);
    assert.equal(state.calls.at(-1).body.variant_id, undefined);
  }
});

test('URL-only US storefront discovery binds one verified item and preserves the exact SKU', async t => {
  const { call, state, error } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  const merchant_domain = 'www.shop.example';
  const url = 'https://' + merchant_domain + '/product-page/seed-tray';
  const initial = { product_url: url + '?utm_source=partner&srsltid=abc-123' };
  const option = { variant_id: 'Seed_0001', variant_title: null, available: true, currency: 'USD',
    unit_price_minor: 1234, options: [] };
  const options = { merchant_domain, market: 'US', currency: 'USD', quantity: 1, product_name: 'Tray', variants: [option] };
  state.prepare = [200, { execution_rail: 'a2a', options }];
  for (const product_url of [url + '?sku=other', url + '#item', url + '?variant=1',
    'https://shop.example/cart/add', 'https://shop.example/login', 'https://a:b@shop.example/product/test']) {
    await error('prepare_purchase', { product_url });
  }
  assert.equal(state.calls.length, 0);
  for (const variant_id of ['000716', 'Seed_0001', 'aaaaaaaa-bbbb-4ccc-8ddd-000000000022']) {
    option.variant_id = variant_id;
    const result = await call('prepare_purchase', initial);
    assert.equal(result.status, 'selection_required');
    assert.equal(result.product_url, url);
    assert.equal(result.variants[0].variant_id, variant_id);
    assert.deepEqual(state.calls.at(-1).body, { merchant_domain, product_url: url,
      quantity: 1, market_country: 'US', item_source: 'cart_link' });
  }
  for (const variants of [[option, { ...option, variant_id: 'other' }], [{ ...option, available: false }],
    [{ ...option, variant_id: 'bad/id' }], [{ ...option, currency: 'CAD' }]]) {
    state.prepare = [200, { execution_rail: 'a2a', options: { ...options, variants } }];
    await assert.rejects(call('prepare_purchase', initial));
  }
  assert.ok(state.calls.every(x => x.route === 'prepare'));
});

test("a store page's own options are listed for the buyer, and the pick is checked again", async t => {
  const { call, state, error } = await fixture(t, { [GUEST_FLAG]: '1' }, policyIdentity);
  const merchant_domain = 'www.shop.example';
  const url = 'https://' + merchant_domain + '/product/canvas-tote/';
  const variant = (variant_id, color, size, unit_price_minor, available = true) => ({ variant_id,
    variant_title: color + ' / ' + size, currency: 'USD', unit_price_minor, available,
    options: [{ name: 'Color', value: color }, { name: 'Size', value: size }] });
  const variants = [variant('11', 'Blue', 'Small', 2400), variant('12', 'Blue', 'Large', 2950),
    variant('13', 'Red', 'Small', 2400, false)];
  const answer = (list, more = {}) => { state.prepare = [200, { execution_rail: 'a2a', options: {
    merchant_domain, market: 'US', currency: 'USD', quantity: 1, product_name: 'Canvas Tote', variants: list, ...more } }]; };
  answer(variants);
  const listed = await call('prepare_purchase', { product_url: url + '?utm_source=partner' });
  assert.equal(listed.status, 'selection_required');
  assert.equal(listed.product_url, url);
  assert.equal(listed.selection, undefined);
  assert.deepEqual(listed.variants, variants);
  assert.equal(state.calls.at(-1).body.variant_id, undefined);

  state.prepare = [200, { execution_rail: 'a2a', selection: { ...selection, merchant_domain, variant_id: '12',
    unit_price_minor: 2950, product_name: 'Canvas Tote', variant_title: 'Blue / Large' } }];
  const picked = await call('prepare_purchase', { product_url: listed.product_url, variant_id: '12' });
  assert.equal(picked.selection.variant_id, '12');
  assert.equal(picked.selection.unit_price_minor, 2950);
  assert.equal(state.calls.at(-1).body.variant_id, '12');

  const [one, two, three] = variants;
  const many = n => Array.from({ length: n }, (_, i) => variant(String(100 + i), 'Blue', String(i), 2400));
  answer(many(50));
  assert.equal((await call('prepare_purchase', { product_url: url })).variants.length, 50);
  for (const [why, list] of Object.entries({
    'more than fifty': many(51),
    'nothing to buy': [{ ...one, available: false }, three],
    'an option without a title': [one, { ...two, variant_title: null }],
    'an option without its choices': [one, { ...two, options: [] }],
    'two options that read the same': [one, { ...one, variant_id: two.variant_id, unit_price_minor: 2950 }],
    'one ID twice': [one, { ...two, variant_id: one.variant_id }],
    'another currency': [one, { ...two, currency: 'CAD' }],
    'no price': [one, { ...two, unit_price_minor: 0 }],
    'an address in a title': [one, { ...two, variant_title: 'https://other.example' }],
    'an unknown field': [one, { ...two, sku: 'A' }],
    'a missing option': [one, null],
  })) {
    answer(list);
    assert.equal((await error('prepare_purchase', { product_url: url })).code, 'MERCHANT_UNAVAILABLE', why);
  }
  // "A / B" with "C" reads like "A" with "B / C" in a title. The choices tell them apart.
  answer([variant('21', 'A / B', 'C', 2400), variant('22', 'A', 'B / C', 2400)]);
  assert.equal((await call('prepare_purchase', { product_url: url })).variants.length, 2);
  // The backend leaves out titles that are all the same.
  const untitled = v => ({ ...v, variant_title: null });
  answer([untitled(variant('21', 'A / B', 'C', 2400)), untitled(variant('22', 'A', 'B / C', 2400))]);
  assert.equal((await call('prepare_purchase', { product_url: url })).variants.length, 2);
  answer([untitled(one), { ...untitled(one), variant_id: two.variant_id }]);
  assert.equal((await error('prepare_purchase', { product_url: url })).code, 'MERCHANT_UNAVAILABLE');
  // Only Shopify lists options on Shopify's own route.
  answer([{ ...one, variant_title: null, options: [] }, two], { storefront_page: true });
  assert.equal((await error('prepare_purchase', { product_url: 'https://' + merchant_domain + '/products/canvas-tote' })).code,
    'MERCHANT_UNAVAILABLE');
  assert.ok(state.calls.every(x => x.route === 'prepare'));
});

test('API key market and shipping schemas follow flag changes without reimporting', async t => {
  const { surface } = await fixture(t, { ...collectFlags, [GUEST_FLAG]: '0', PIVOTA_ENV: 'production' });
  const Ajv = require('ajv');
  const ajv = new Ajv({ strict: false });
  const tool = name => surface.tools.find(x => x.name === name);
  for (const [flag, env, multi] of [['0', 'production', false], ['1', 'production', true],
    ['1', 'sandbox', false], ['1', 'production', true], ['0', 'production', false]]) {
    process.env[GUEST_FLAG] = flag;
    process.env.PIVOTA_ENV = env;
    const read = tool('prepare_purchase');
    if (multi) assert.match(read.description, /selection_required.*prepare_purchase again/);
    const preview = ajv.compile(read.inputSchema);
    const checkout = ajv.compile(tool('start_purchase').inputSchema);
    assert.equal(preview({ product_url: pdp }), multi);
    for (const [country, currency] of Object.entries({ US: 'USD', CA: 'CAD', HK: 'HKD', JP: 'JPY' })) {
      const allowed = multi || country === 'US';
      assert.equal(preview({ ...prepare, market_country: country }), allowed);
      assert.equal(checkout({ ...start, expected_currency: currency,
        shipping_address: { ...start.shipping_address, country } }), allowed, flag + env + country);
    }
    const { customer_email, shipping_address, ...rest } = start;
    assert.equal(checkout({ ...rest, collect_shipping: true, expected_currency: 'CAD' }), false);
  }
});

test('50 synthetic storefront selectors preserve exact URL and ID in hosted and partner preview calls', async t => {
  const cases = require('./fixtures/agenpaz-preview-50.json');
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  assert.equal(new Set(cases.map(c => c.product_url)).size, 50);
  assert.equal(new Set(cases.map(c => new URL(c.product_url).hostname)).size, 41);
  assert.ok(cases.every(c => new URL(c.product_url).hostname.endsWith('.example')));
  for (const hosted of [true, false]) {
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    const context = { ...session, hosted_purchase: hosted };
    for (const row of cases) {
      const { product_url, variant_id } = row;
      const merchant_domain = new URL(product_url).hostname;
      const args = { ...prepare, product_url, variant_id, merchant_domain };
      assert.equal(typeof variant_id, 'string');
      {
        // A different synthetic price forces the surface to use the fresh response.
        const consent = hosted ? { consent_mode: 'hosted', consent_required: true, consent_version: 'fixture-1' } : {};
        const proof = { ...selection, variant_id, merchant_domain, unit_price_minor: 137 };
        state.prepare = [200, { execution_rail: 'a2a', selection: proof, ...consent }];
        const result = await call('prepare_purchase', args, context);
        assert.equal(result.selection.variant_id, variant_id, row.case);
        assert.equal(result.selection.unit_price_minor, 137, row.case);
        assert.equal(result.consent_version, consent.consent_version, row.case);
      }
      {
        // Formerly blocked paths should now reach verification. A refusal
        // supplied there must never be presented as a purchase selection.
        state.prepare = [409, { error: 'row_variant_unverified', verification_reason:
          'checkout_unverified' }];
        const failure = await error('prepare_purchase', args, context);
        assert.equal(failure.code, 'OPERATION_NOT_ALLOWED', row.case);
      }
      const latest = state.calls.at(-1);
      assert.equal(latest.route, 'prepare');
      assert.equal(latest.body.product_url, product_url, row.case);
      assert.equal(latest.body.variant_id, variant_id, row.case);
    }
  }
  assert.equal(state.calls.length, 200);
  assert.equal(state.reads, 0);
});

test('a store denial stops a product read without retrying or treating caller authorization as a store refusal', async t => {
  const { state, call } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  const args = { product_url: pdp, variant_id: '54559724568649' };
  const detail = { error: 'row_variant_unverified', verification_reason: 'store_access_denied', message: 'untrusted store text' };
  const wrapped = { status: 'error', error: { code: 'CONFLICT', message: detail.error, details: detail }, detail };
  for (const body of [detail, wrapped]) {
    state.prepare = [409, body];
    assert.deepEqual(await call('read_storefront_product', args), {
      readable: false, can_start_purchase: false, checkout_readiness: 'not_checked', payment_readiness: 'not_checked',
      reason: 'store_access_denied',
      message: 'The store declined product verification. Look for the same item at another seller and verify its price and stock.',
    });
  }
  state.prepare = [409, { ...wrapped, detail: { ...detail, verification_reason: 'store_timeout' } }];
  const conflict = await call('read_storefront_product', args);
  assert.equal(conflict.readable, false);
  assert.equal(conflict.reason, undefined);
  state.prepare = [403, detail];
  await assert.rejects(call('read_storefront_product', args));
  assert.equal(state.calls.length, 4);
  assert.ok(state.calls.every(c => c.body.purpose === 'product_read'));
});

test('a seller refusal is explicit only on a product read and never echoes merchant text', async t => {
  const { state, call } = await fixture(t, { ...GUEST_ON, AGENPAZ_PRODUCT_READ_ENABLED: '1' }, policyIdentity);
  const args = { product_url: pdp, variant_id: '54559724568649' };
  for (const body of [{ error: 'seller_identity_unverified' },
    { detail: { error: 'seller_identity_unverified', message: 'untrusted store text' } }]) {
    state.prepare = [409, body];
    const result = await call('read_storefront_product', args);
    assert.deepEqual(result, { readable: false, can_start_purchase: false,
      checkout_readiness: 'not_checked', payment_readiness: 'not_checked',
      reason: 'seller_identity_unverified',
      message: "The store's seller identity could not be verified for this product." });
  }
  state.prepare = [403, { error: 'seller_identity_unverified' }];
  await assert.rejects(call('read_storefront_product', args));
  assert.ok(state.calls.every(c => c.body.purpose === 'product_read'));
});

test('the log names the arguments a start_purchase came with, and never what was in them', async t => {
  const { state, call, error } = await fixture(t);
  const lines = () => state.logs.filter(entry => entry && entry.event === 'start_purchase_arguments');
  const mastercard = { type: 'card', network: 'mastercard' };
  await call('start_purchase', { ...start, payment_method: mastercard });
  assert.equal(lines().length, 1);
  assert.deepEqual([...lines()[0].fields].sort(), Object.keys({ ...start, payment_method: 1 }).sort());
  assert.deepEqual([lines()[0].unknown_fields, lines()[0].payment_method], [0, 'card:mastercard']);
  await call('start_purchase', start);
  assert.equal('payment_method' in lines()[1], false, 'one that never arrived is missing from the line');
  assert.equal(lines()[1].fields.includes('payment_method'), false);

  // Everything a caller can write, in the values, in the method and in a name of its own: none of it is in a line.
  const secret = 'PRIVATE-4111111111111111-buyer@example.test';
  for (const args of [
    { ...start, payment_method: { type: 'card', network: secret } }, { ...start, payment_method: secret },
    { ...start, payment_method: { ...mastercard, note: secret } }, { ...start, [secret]: secret, another: secret },
    { ...start, merchant_domain: secret, product_url: secret, variant_id: secret, customer_email: secret, consent_version: secret,
      idempotency_key: secret, quantity: secret, shipping_address: { name: secret, [secret]: secret } },
  ]) await error('start_purchase', args);
  const refused = lines().slice(2);
  assert.equal(refused.length, 5, 'a refused call is logged too');
  assert.deepEqual(refused.map(l => l.payment_method), ['unreadable', 'unreadable', 'unreadable', undefined, undefined]);
  assert.deepEqual(refused.map(l => l.unknown_fields), [0, 0, 0, 2, 0]);
  const written = JSON.stringify(lines());
  assert.ok(!written.includes('PRIVATE') && !written.includes('4111') && !written.includes('example.test'));
  for (const value of Object.values(start).filter(v => typeof v === 'string')) assert.ok(!written.includes(value), 'no value');
  for (const line of lines()) assert.deepEqual(Object.keys(line).filter(k => !['event', 'fields', 'unknown_fields', 'payment_method'].includes(k)), []);
});

test('a log that fails never costs the buyer the purchase', async t => {
  const { state, call } = await fixture(t);
  state.logs.push = (entry) => { if (entry.event === 'start_purchase_arguments') throw new Error('log is down'); };
  await call('start_purchase', start);
  assert.ok(state.calls.some(c => c.route === 'create'));
});

test('SHOPLINE evidence stays on the exact long ID and merchant without exposing a cart URL', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'demo.myshopline.com';
  const variant_id = '18074622181712579854172275';
  const args = { ...prepare, merchant_domain, variant_id, product_url: 'https://' + merchant_domain + '/products/item' };
  const product_key = 'storefront_live:v1:shopline.' + 'a'.repeat(64) + ':' + variant_id;
  const checkout_compatibility = { ...compatibility, native_evidence: 'shopline', ucp_catalog: 'unverified',
    ucp_checkout: 'unverified' };
  const selected = { ...selection, merchant_domain, variant_id, product_key };
  state.prepare = [200, { selection: selected, execution_rail: 'a2a', checkout_compatibility }];
  const result = await call('prepare_purchase', args);
  assert.deepEqual(result.checkout_compatibility, checkout_compatibility);
  assert.equal(result.selection.variant_id, variant_id);
  assert.doesNotMatch(JSON.stringify(result), /storefront_live|\/cart\//);
  const { compatibilityFields } = require('../src/services/checkoutCompatibility');
  for (const bad of [{ merchant_domain: merchant_domain + '.example' }, { merchant_domain: 'other.example' },
    { variant_id: '111', product_key: product_key.replace(variant_id, '111') }, { quantity: 2 },
    { product_key: product_key.replace('shopline', 'structured') }]) {
    assert.deepEqual(compatibilityFields({ ...state.prepare[1], selection: { ...selected, ...bad } }), {});
  }
});

test('typed merchant actions require the exact form POST selection and grant no execution', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  const { compatibilityFields } = require('../src/services/checkoutCompatibility');
  for (const [native_evidence, variant_id, path] of [
    ['shoplazza_ajax', '22222222-0000-0000-0000-000000000002', '/products/tray'],
    ['shoplazza_store_ajax', '22222222-0000-0000-0000-000000000002', '/products/tray'],
    ['multipart_form', '123', '/product/123'],
  ]) {
    const product_key = 'storefront_live:v1:formpost.' + 'a'.repeat(64) + ':' + variant_id;
    const selected = { ...selection, variant_id, product_key };
    const proof = { ...compatibility, native_evidence, ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
    const answer = { selection: selected, execution_rail: 'a2a', checkout_compatibility: proof };
    state.prepare = [200, answer];
    const result = await call('prepare_purchase', { ...prepare, variant_id, product_url: 'https://shop.example' + path });
    assert.deepEqual(result.checkout_compatibility, proof);
    assert.doesNotMatch(JSON.stringify(result), /session_id|storefront_live|\/api\/cart|\/cart\/add/);
    for (const bad of [{ quantity: 2 }, { product_key: product_key.replace('formpost', 'formget') },
      { currency: 'JPY' }, { market: 'MY' }, { variant_id: '124' }]) {
      assert.deepEqual(compatibilityFields({ ...answer, selection: { ...selected, ...bad } }), {});
    }
    for (const bad of [{ native_evidence: native_evidence === 'multipart_form' ? 'shoplazza_store_ajax' : 'multipart_form' },
      { session_id: 'PRIVATE' }, { guest_checkout: 'verified' }, { payment: 'verified' }]) {
      assert.deepEqual(compatibilityFields({ ...answer, checkout_compatibility: { ...proof, ...bad } }), {});
    }
  }
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('SHOPLINE domain proof is bound to a custom host, distinct strategy and US long ID', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  const { compatibilityFields } = require('../src/services/checkoutCompatibility');
  const variant_id = '18074622181712579854172275';
  const product_key = 'storefront_live:v1:shoplinedomain.' + 'a'.repeat(64) + ':' + variant_id;
  const proof = { ...compatibility, native_evidence: 'shopline_domain', ucp_catalog: 'not_checked', ucp_checkout: 'not_checked' };
  const selected = { ...selection, variant_id, product_key };
  const answer = { selection: selected, execution_rail: 'a2a', checkout_compatibility: proof };
  state.prepare = [200, answer];
  const result = await call('prepare_purchase', { ...prepare, variant_id, product_url: pdp });
  assert.deepEqual(result.checkout_compatibility, proof);
  assert.doesNotMatch(JSON.stringify(result), /storefront_live|\/cart\/|storeId|store_id|handle/);
  for (const merchant_domain of [null, 'myshopline.com', 'bad.myshopline.com', 'a..com', 'a.com:443', 'a.com/path', 'a.com@b.example']) {
    assert.deepEqual(compatibilityFields({ ...answer, selection: { ...selected, merchant_domain } }), {});
  }
  for (const change of [{ quantity: 2 }, { currency: 'JPY' }, { market: 'JP' },
    { variant_id: '123', product_key: product_key.replace(variant_id, '123') },
    { product_key: product_key.replace('shoplinedomain', 'shopline') }]) {
    assert.deepEqual(compatibilityFields({ ...answer, selection: { ...selected, ...change } }), {});
  }
  for (const change of [{ shop_id: 'private' }, { native_evidence: 'shopline' }, { guest_checkout: 'verified' }]) {
    assert.deepEqual(compatibilityFields({ ...answer, checkout_compatibility: { ...proof, ...change } }), {});
  }
  assert.deepEqual(state.calls.map(c => c.route), ['prepare']);
});

test('pasted SHOPLINE and Shoplazza selectors require a matching signed one-unit preview', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  for (const [host, field, id, platform, native_evidence] of [
    ['demo.myshopline.com', 'sku', '18074622181712579854172275', 'shopline', 'shopline'],
    ['shop.example', 'sku', '18074622181712579854172275', 'shoplinedomain', 'shopline_domain'],
    ['shop.example', 'variant', '22222222-0000-0000-0000-000000000002', 'formpost', 'shoplazza_ajax'],
    ['www.shop.example', 'variant', '22222222-0000-0000-0000-000000000002', 'formpost', 'shoplazza_store_ajax'],
  ]) {
    const plain = 'https://' + host + '/products/tray';
    const product_url = plain + '?' + field + '=' + id;
    const product_key = 'storefront_live:v1:' + platform + '.' + 'a'.repeat(64) + ':' + id;
    const exact = { ...selection, merchant_domain: host, variant_id: id, product_key };
    const proof = { ...compatibility, native_evidence, ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
    const answer = { selection: exact, execution_rail: 'a2a', checkout_compatibility: proof };
    state.prepare = [200, answer];
    const tagged = product_url.replace('?', '?utm_source=campaign-test&') + '&utm_medium=mail&gclid=opaque';
    for (const args of [{ product_url }, { ...prepare, merchant_domain: host, product_url, variant_id: id },
      { product_url: tagged }, { product_url: product_url + '&utm_campaign=campaign-test', variant_id: id }]) {
      const result = await call('prepare_purchase', args);
      assert.equal(result.product_url, plain);
      assert.doesNotMatch(JSON.stringify(result), /campaign-test|opaque|utm_source/);
      assert.equal(result.selection.variant_id, id);
      assert.deepEqual(result.checkout_compatibility, proof);
      assert.deepEqual(state.calls.at(-1).body, { merchant_domain: host, product_url: plain, variant_id: id,
        item_source: 'cart_link', quantity: 1, market_country: 'US' });
    }
    for (const invalid of [undefined, { ...proof, payment: 'verified' }, { ...proof, native_evidence: 'form' }]) {
      state.prepare = [200, { ...answer, checkout_compatibility: invalid }];
      await error('prepare_purchase', { product_url });
      await error('prepare_purchase', { product_url: tagged });
    }
    const before = state.calls.length;
    for (const extra of [{ variant_id: '123' }, { merchant_domain: 'other.example' }, { quantity: 2 },
      { market_country: 'CA' }, { product_url: product_url + '&size=L' }, { product_url: product_url + '#blue' },
      { product_url: product_url + '&' + field + '=' + id }, { product_url: product_url.replace('/products/', '/en/products/') },
      { product_url: product_url.replace('?', '?%73') }, { product_url: product_url.replace('tray', 'cart-add') }]) {
      await error('prepare_purchase', { product_url, ...extra });
    }
    for (const suffix of ['&utm_source=again', '&utm_term=', '&utm_campaign=a%26size%3DL',
      '&utm_content=' + 'x'.repeat(129), '&quantity=2', '&country=US', '&discount=red', '#red',
      '&pvt_rk=tracking', '&' + field + '=' + id, '&' + (field === 'sku' ? 'variant' : 'sku') + '=' + id]) {
      await error('prepare_purchase', { product_url: tagged + suffix });
      assert.equal(state.calls.length, before, host + suffix);
    }
    await error('prepare_purchase', { product_url: tagged, variant_id: '123' });
    await error('start_purchase', { ...start, merchant_domain: host, product_url: tagged, variant_id: id });
    await error('start_purchase', { ...start, merchant_domain: host, product_url, variant_id: id });
    assert.equal(state.calls.length, before);
  }
  assert.ok(state.calls.every(c => c.route === 'prepare' && c.headers[compatibilityHeader] === 'v2'));
});

test('internal tags cannot override an exact Shoplazza option on prepare or start', async t => {
  const { state, call } = await fixture(t, GUEST_ON, policyIdentity);
  const option = '22222222-0000-0000-0000-000000000002';
  const other = '33333333-0000-0000-0000-000000000003';
  for (const hosted of [false, true]) {
    const context = { ...session, hosted_purchase: hosted };
    state.auth = hosted ? { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' } : auth;
    for (const key of ['pvt_rk', 'pvt_click_id']) {
      const tag = key + '=tag';
      for (const query of ['?utm_source=badge&variant=' + option + '#' + tag,
        '?' + tag + '&variant=' + option + '#reviews', '?variant=' + option + '&' + tag,
        '?' + tag + '#variant=' + option]) {
        for (const variant_id of [option, other]) {
          const input = { product_url: pdp + query, variant_id };
          await assert.rejects(call('prepare_purchase', { ...prepare, ...input }, context));
          await assert.rejects(call('start_purchase', { ...start, ...input }, context));
        }
      }
    }
  }
  assert.equal(state.calls.length, 0);
});

test('agent_go_live_required on prepare_purchase and start_purchase directs partners to the developer Go-Live page', async t => {
  const { state, error } = await fixture(t);
  const envelope = {
    status: 'error',
    error: {
      code: 'CONFLICT',
      message: 'agent_go_live_required',
      details: { error: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' },
    },
    detail: { error: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' },
  };
  for (const body of [{ error: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' }, envelope]) {
    state.prepare = [409, body];
    const prepErr = await error('prepare_purchase', prepare);
    assert.equal(prepErr.code, 'OPERATION_NOT_ALLOWED');
    assert.equal(prepErr.retriable, false);
    assert.deepEqual(prepErr.detail, { reason: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' });
    assert.match(prepErr.message, /developer\.pivota\.cc\/go-live/);
    assert.match(prepErr.recovery, /developer\.pivota\.cc\/go-live/);

    state.create = [409, body];
    const startErr = await error('start_purchase', start);
    assert.equal(startErr.code, 'OPERATION_NOT_ALLOWED');
    assert.equal(startErr.retriable, false);
    assert.deepEqual(startErr.detail, {
      reason: 'purchase_refused',
      refusal_code: 'agent_go_live_required',
      go_live_url: 'https://developer.pivota.cc/go-live',
    });
    assert.match(startErr.message, /opened nothing.*developer\.pivota\.cc\/go-live/);
    assert.match(startErr.recovery, /get_order.*developer\.pivota\.cc\/go-live/);
  }
});

test('go-live create response requires status 409, matching envelope and safe fixed URL', async t => {
  const { state, error } = await fixture(t);
  const reason = 'agent_go_live_required';
  const poison = 'https://attacker.invalid/go-live';
  for (const status of [400, 403, 422, 500, 503]) {
    state.create = [status, { error: reason, go_live_url: poison }];
    const out = await error('start_purchase', start);
    assert.equal(out.code, 'CHECKOUT_OUTCOME_UNKNOWN');
    assert.ok(!JSON.stringify(out).includes(poison));
  }
  state.create = [409, { error: reason, detail: { error: 'different_reason' } }];
  assert.equal((await error('start_purchase', start)).code, 'CHECKOUT_OUTCOME_UNKNOWN');
  state.create = [409, { error: reason, go_live_url: poison }];
  const out = await error('start_purchase', start);
  assert.equal(out.detail.go_live_url, 'https://developer.pivota.cc/go-live');
  assert.ok(!JSON.stringify(out).includes(poison));
});

test('SHOPLINE market and SKU agree with the signed US tenant preview only', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const host = 'demo.myshopline.com';
  const plain = 'https://' + host + '/products/tray';
  const id = '18074622181712579854172275';
  const sku = 'sku=' + id;
  const product_key = 'storefront_live:v1:shopline.' + 'a'.repeat(64) + ':' + id;
  const exact = { ...selection, merchant_domain: host, variant_id: id, product_key };
  const proof = { ...compatibility, native_evidence: 'shopline', ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
  const answer = { selection: exact, execution_rail: 'a2a', checkout_compatibility: proof };
  state.prepare = [200, answer];
  for (const query of [sku + '&country=US', 'country=US&' + sku]) {
    const product_url = plain + '?' + query;
    for (const extra of [{}, { variant_id: id, market_country: 'US' }]) {
      const result = await call('prepare_purchase', { product_url, ...extra });
      assert.equal(result.product_url, plain);
      assert.deepEqual(result.checkout_compatibility, proof);
      assert.deepEqual(state.calls.at(-1).body, { merchant_domain: host, product_url: plain, variant_id: id,
        item_source: 'cart_link', quantity: 1, market_country: 'US' });
    }
  }
  const product_url = plain + '?' + sku + '&country=US';
  const before = state.calls.length;
  for (const query of ['country=CA', 'country=us', 'country=%55S', 'coun%74ry=US', 'country=US&country=US',
    'country=US&' + sku, 'country=US&', 'country=US#frag', 'country=US&tracking=ad']) {
    await error('prepare_purchase', { product_url: plain + '?' + sku + '&' + query });
  }
  for (const extra of [{ market_country: 'JP' }, { quantity: 2 }, { variant_id: id + '0' },
    { product_url: product_url.replace(host, 'garden.example') }, { product_url: product_url.replace('/products/', '/en-us/products/') },
    { product_url: product_url.replace(sku, 'variant=22222222-0000-0000-0000-000000000002') }]) {
    await error('prepare_purchase', { product_url, ...extra });
  }
  await error('start_purchase', { ...start, product_url, merchant_domain: host, variant_id: id });
  assert.equal(state.calls.length, before);
  for (const change of [{ checkout_compatibility: undefined }, { checkout_compatibility: { ...proof, native_evidence: 'shopline_domain' } },
    { selection: { ...exact, variant_id: id + '1' } }, { checkout_compatibility: { ...proof, payment: 'verified' } }]) {
    state.prepare = [200, { ...answer, ...change }];
    await error('prepare_purchase', { product_url });
  }
  assert.ok(state.calls.every(c => c.route === 'prepare' && c.headers[compatibilityHeader] === 'v2'));
});

test('SHOPLINE market and identity refusals stop at the original preview', async t => {
  const { state, error } = await fixture(t, GUEST_ON, policyIdentity);
  const id = '18074622181712579854172275';
  for (const [host, query] of [
    ['demo.myshopline.com', 'country=US&sku=' + id],
    ['demo.myshopline.com', 'sku=' + id + '&country=US'],
    ['shop.example', 'sku=' + id],
  ]) {
    const plain = 'https://' + host + '/products/tray';
    for (const verification_reason of ['price_unverified', 'product_url_mismatch']) {
      const detail = { error: 'row_variant_unverified', verification_reason };
      state.prepare = [409, { detail }];
      const before = state.calls.length;
      const failure = await error('prepare_purchase', { product_url: plain + '?' + query });
      assert.equal(failure.code, 'OPERATION_NOT_ALLOWED');
      assert.equal(failure.detail.verification_reason, verification_reason);
      assert.equal(failure.detail.can_start_purchase, false);
      assert.equal(failure.detail.verified, false);
      assert.equal(state.calls.length, before + 1);
      const request = state.calls.at(-1);
      assert.equal(request.route, 'prepare');
      assert.equal(request.headers[compatibilityHeader], 'v2');
      assert.deepEqual(request.body, { merchant_domain: host, product_url: plain, variant_id: id,
        item_source: 'cart_link', quantity: 1, market_country: 'US' });
    }
  }
});


test('a SHOPLINE tenant market link needs a separate exact SKU and fresh tenant evidence', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'demo.myshopline.com';
  const plain = 'https://' + merchant_domain + '/products/tray';
  const variant_id = '18074622181712579854172275';
  const product_url = plain + '?country=US';
  const input = { product_url, variant_id };
  const product_key = 'storefront_live:v1:shopline.' + 'a'.repeat(64) + ':' + variant_id;
  const exact = { ...selection, merchant_domain, variant_id, product_key };
  const proof = { ...compatibility, native_evidence: 'shopline', ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
  const answer = { selection: exact, execution_rail: 'a2a', checkout_compatibility: proof };
  state.prepare = [200, answer];
  const missing = await error('prepare_purchase', { product_url });
  assert.match(JSON.stringify(missing), /long numeric SKU/);
  for (const override of [
    { variant_id: '123' }, { variant_id: '0' + variant_id }, { variant_id: Number(variant_id) },
    { variant_id: '22222222-0000-0000-0000-000000000002' }, { variant_id: variant_id + '\n' },
    { quantity: 2 }, { market_country: 'CA' }, { merchant_domain: 'other.myshopline.com' },
    { product_url: product_url.replace(merchant_domain, 'custom.example') },
    { product_url: product_url.replace('/products/', '/en-us/products/') },
    ...['country=JP', 'country=us', 'country=%55S', 'country=US&country=US', 'country=US#x',
      'country=US&x=1', 'country=US&', 'country=US&sku=' + variant_id + '1'].map(q => ({ product_url: plain + '?' + q })),
  ]) await error('prepare_purchase', { ...input, ...override });
  await error('start_purchase', { ...start, merchant_domain, ...input });
  assert.equal(state.calls.length, 0);
  const out = await call('prepare_purchase', input);
  assert.equal(out.product_url, plain);
  assert.equal(out.selection.variant_id, variant_id);
  assert.deepEqual(out.checkout_compatibility, proof);
  const failures = [
    [409, { detail: { error: 'row_variant_unverified', verification_reason: 'price_unverified' } }],
    [200, { ...answer, checkout_compatibility: undefined }],
    [200, { ...answer, checkout_compatibility: { ...proof, native_evidence: 'shopline_domain' } }],
    [200, { ...answer, selection: { ...exact, variant_id: variant_id + '1' } }],
    [200, { ...answer, selection: { ...exact, currency: 'JPY' } }],
  ];
  for (const response of failures) {
    state.prepare = response;
    await error('prepare_purchase', input);
  }
  assert.equal(state.calls.length, failures.length + 1);
  for (const request of state.calls) {
    assert.equal(request.route, 'prepare');
    assert.equal(request.headers[compatibilityHeader], 'v2');
    assert.deepEqual(request.body, { merchant_domain, product_url: plain, variant_id,
      item_source: 'cart_link', quantity: 1, market_country: 'US' });
  }
});

test('verified Shoplazza store picker lists a complete matrix without choosing a UUID', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'www.shop.example';
  const product_url = 'https://' + merchant_domain + '/products/tray';
  const variants = ['Red-S', 'Red-M', 'Blue-S', 'Blue-M'].map((variant_title, i) => ({
    variant_id: '22222222-0000-0000-0000-00000000000' + i, variant_title,
    available: true, unit_price_minor: 1250, currency: 'USD',
    options: variant_title.split('-').map((value, j) => ({ name: j ? 'Size' : 'Color', value })),
  }));
  const options = { storefront_page: true, option_source: 'shoplazza_store_ajax', merchant_domain,
    market: 'US', currency: 'USD', quantity: 1, product_name: 'Tray', variants };
  state.prepare = [200, { execution_rail: 'a2a', options }];
  const out = await call('prepare_purchase', { product_url });
  assert.deepEqual(out, { status: 'selection_required', product_url, merchant_domain, market: 'US',
    currency: 'USD', product_name: 'Tray', quantity: 1, variants });
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].body.variant_id, undefined);
  // A picker cannot stand in for the subsequent exact read.
  for (const { variant_id } of out.variants) {
    const count = state.calls.length;
    await error('prepare_purchase', { product_url, variant_id });
    assert.equal(state.calls.length, count + 1);
    assert.equal(state.calls.at(-1).body.variant_id, variant_id);
  }
  const variant_id = out.variants[3].variant_id;
  const product_key = 'storefront_live:v1:formpost.' + 'a'.repeat(64) + ':' + variant_id;
  state.prepare = [200, { execution_rail: 'a2a',
    selection: { ...selection, product_key, merchant_domain, variant_id, unit_price_minor: 1250 },
    checkout_compatibility: { ...compatibility, native_evidence: 'shoplazza_store_ajax',
      ucp_catalog: 'unverified', ucp_checkout: 'unverified' } }];
  const exact = await call('prepare_purchase', { product_url, variant_id });
  assert.equal(exact.selection.variant_id, variant_id);
  assert.equal(state.calls.at(-1).body.variant_id, variant_id);
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('option lists cannot cross seller, route, currency, or option boundaries', async t => {
  const { state, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'shop.example';
  const product_url = 'https://' + merchant_domain + '/products/tray';
  const row = (color, size, n) => ({
    variant_id: '22222222-0000-0000-0000-' + String(n).padStart(12, '0'), variant_title: color + '-' + size,
    available: true, unit_price_minor: 1250, currency: 'USD',
    options: [{ name: 'Color', value: color }, { name: 'Size', value: size }],
  });
  const one = row('Red', 'S', 1), two = row('Red', 'M', 2);
  const options = { storefront_page: true, option_source: 'shoplazza_store_ajax', merchant_domain,
    market: 'US', currency: 'USD', quantity: 1, product_name: 'Tray', variants: [one, two] };
  const { option_source, ...unproven } = options;
  const { storefront_page, ...noPage } = options;
  const replies = [unproven, noPage, { ...options, storefront_page: false },
    ...[{ option_source: 'shoplazza_ajax' }, { option_source: 'shopline' }, { option_source: null },
      { seller: 'private' }, { merchant_domain: 'other.example' }, { quantity: 2 }, { market: 'CA' },
      { currency: 'JPY' }, { variants: [one] }, { variants: [one, two, row('Blue', 'M', 3)] },
      { variants: Array.from({ length: 51 }, (_, i) => row('Red', String(i), i)) },
    ].map(delta => ({ ...options, ...delta })),
    ...[{ variant_id: '7' }, { variant_id: '00000000-0000-0000-0000-000000000000' },
      { variant_id: one.variant_id }, { variant_title: 'Green-M' },
      { available: false }, { unit_price_minor: 1200 }, { currency: 'CAD' }, { extra: true },
      { options: [] }, { options: two.options.slice().reverse() }, { options: [{ name: 'Size', value: 'M' }] },
      { options: [{ name: 'Size', value: 'Red' }, two.options[1]] },
      { options: [two.options[0], { ...two.options[1], seller: 'private' }] },
      { ...one, variant_id: two.variant_id }, row('Red', '<M>', 2), row('Red', ' M', 2),
    ].map(delta => ({ ...options, variants: [one, { ...two, ...delta }] }))];
  for (const reply of replies) {
    state.prepare = [200, { execution_rail: 'a2a', options: reply }];
    await error('prepare_purchase', { product_url });
  }
  state.prepare = [200, { execution_rail: 'a2a', options }];
  for (const path of ['/shop/tray', '/en-us/products/tray', '/products/tray/', '/products/tray?_pos=1']) {
    await error('prepare_purchase', { product_url: 'https://' + merchant_domain + path });
  }
  assert.ok(state.calls.every(c => c.route === 'prepare'));
});

test('tagged US tenant links use the separately supplied SHOPLINE SKU only on a verified preview', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  const merchant_domain = 'demo.myshopline.com';
  const plain = 'https://' + merchant_domain + '/products/tray';
  const variant_id = '18074622181712579854172275';
  const product_key = 'storefront_live:v1:shopline.' + 'a'.repeat(64) + ':' + variant_id;
  const exact = { ...selection, merchant_domain, variant_id, product_key };
  const proof = { ...compatibility, native_evidence: 'shopline', ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
  const answer = { selection: exact, execution_rail: 'a2a', checkout_compatibility: proof };
  const query = 'utm_source=tagged&country=US&gclid=abc';
  const product_url = plain + '?' + query;
  const input = { product_url, variant_id };
  state.prepare = [200, answer];

  for (const suffix of ['&utm_source=other', '&gclid=abc', '&utm_term=', '&utm_medium=blue%26size', '&',
    '&country=CA', '&country=US', '&currency=USD', '&pvt_rk=tag', '#pvt_rk=tag', '&quantity=2',
    '&sku=' + variant_id, '&sku=' + variant_id + '1', '&variant=123', '&%73ku=123', '&discount=sale']) {
    await error('prepare_purchase', { ...input, product_url: product_url + suffix });
  }
  for (const change of [{ product_url: product_url.replace('country=US', 'country=JP') },
    { product_url: product_url.replace('country=US', 'country=%55S') },
    { product_url: product_url.replace(merchant_domain, 'other.example') },
    { quantity: 2 }, { market_country: 'JP' }, { variant_id: '123' }, { variant_id: '0' + variant_id },
    { merchant_domain: 'other.myshopline.com' }]) await error('prepare_purchase', { ...input, ...change });
  await error('prepare_purchase', { product_url });
  await error('start_purchase', { ...start, merchant_domain, ...input });
  assert.equal(state.calls.length, 0);

  for (const fields of [query, 'country=US&utm_campaign=tagged', 'srsltid=tagged&country=US']) {
    const out = await call('prepare_purchase', { ...input, product_url: plain + '?' + fields });
    assert.equal(out.product_url, plain);
    assert.equal(out.selection.variant_id, variant_id);
    assert.deepEqual(out.checkout_compatibility, proof);
    assert.doesNotMatch(JSON.stringify(out), /tagged|utm_|gclid|srsltid/);
  }
  for (const change of [{ checkout_compatibility: undefined },
    { checkout_compatibility: { ...proof, native_evidence: 'shopline_domain' } },
    { selection: { ...exact, currency: 'JPY' } }, { selection: { ...exact, variant_id: variant_id + '1' } }]) {
    state.prepare = [200, { ...answer, ...change }];
    await error('prepare_purchase', input);
  }
  assert.equal(state.calls.length, 7);
  for (const request of state.calls) {
    assert.equal(request.route, 'prepare');
    assert.equal(request.headers[compatibilityHeader], 'v2');
    assert.deepEqual(request.body, { merchant_domain, product_url: plain, variant_id,
      item_source: 'cart_link', quantity: 1, market_country: 'US' });
  }
});

test('verified one-unit previews keep the exact product address and ID across campaign links', async t => {
  const { state, call, error } = await fixture(t, GUEST_ON, policyIdentity);
  for (const [host, path, variant_id, platform, native_evidence, selector] of [
    ['demo.myshopline.com', '/products/tray', '18074622181712579854172275', 'shopline', 'shopline', 'sku'],
    ['shop.example', '/products/tray', '22222222-0000-0000-0000-000000000002', 'formpost', 'shoplazza_store_ajax', 'variant'],
    ['shop.example', '/product/tray-blue/', '111', 'woocommerce', 'woocommerce'],
    ['shop.example', '/blue-tray/', '111', 'bigcommerce', 'bigcommerce'],
    ['shop.example', '/product/111', '111', 'formpost', 'multipart_form'],
  ]) {
    const plain = 'https://' + host + path;
    const product_key = 'storefront_live:v1:' + platform + '.' + 'a'.repeat(64) + ':' + variant_id;
    const proof = { ...compatibility, native_evidence, ucp_catalog: 'unverified', ucp_checkout: 'unverified' };
    const answer = { selection: { ...selection, merchant_domain: host, variant_id, product_key }, execution_rail: 'a2a' };
    const fields = ['gad_source=1', 'gad_campaignid=123', 'utm_id=PRIVATE', 'utm_campaign=tray-in-blue',
      'msclkid=opaque', 'ttclid=opaque'];
    if (selector) fields.splice(2, 0, selector + '=' + variant_id);
    const product_url = plain + '?' + fields.join('&');
    const args = { product_url, variant_id };
    state.prepare = [200, { ...answer, checkout_compatibility: proof }];
    for (const input of [args, selector ? { product_url } : { variant_id, product_url: plain + '?utm_source=PRIVATE' }]) {
      const out = await call('prepare_purchase', input);
      assert.equal(out.product_url, plain);
      assert.equal(out.selection.variant_id, variant_id);
      assert.deepEqual(out.checkout_compatibility, proof);
      assert.deepEqual(state.calls.at(-1).body, { merchant_domain: host, product_url: plain, variant_id,
        market_country: 'US', quantity: 1, item_source: 'cart_link' });
      assert.doesNotMatch(JSON.stringify(out), /PRIVATE|opaque|utm_|gad_|storefront_live/);
    }
    if (selector === 'sku') {
      const market = product_url.replace('sku=' + variant_id, 'country=US');
      assert.equal((await call('prepare_purchase', { ...args, product_url: market })).product_url, plain);
    }
    if (!selector) {
      // Ordinary form links retain the legacy response without native evidence.
      state.prepare = [200, answer];
      const legacy = await call('prepare_purchase', { variant_id, product_url: plain + '?utm_campaign=blue+tray' });
      assert.equal(legacy.product_url, undefined);
      assert.equal(legacy.checkout_compatibility, undefined);
      const before = state.calls.length;
      await error('prepare_purchase', { ...args, product_url: product_url + '&variant=123' });
      await error('prepare_purchase', { ...args, product_url: product_url + '&size=other' });
      assert.equal(state.calls.length, before);
      continue;
    }
    for (const checkout_compatibility of [undefined, { ...proof, payment: 'authorized' }]) {
      state.prepare = [200, { ...answer, checkout_compatibility }];
      await error('prepare_purchase', args);
    }
    const before = state.calls.length;
    for (const suffix of ['&gad_source=2', '&utm_term=a+b', '&utm_term=a%20b', '&utm_content=red%26size%3DL', '&utm_term=%2520',
      '&discount=1', '&currency=JPY', '&sku=other', '&variant=123', '&country=JP', '#pvt_rk=tag']) {
      await error('prepare_purchase', { ...args, product_url: product_url + suffix });
    }
    await error('start_purchase', { ...start, ...args, merchant_domain: host });
    assert.equal(state.calls.length, before);
  }
  assert.doesNotMatch(JSON.stringify(state.logs), /PRIVATE|opaque|utm_|gad_/);
});
