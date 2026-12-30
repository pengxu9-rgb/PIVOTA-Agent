'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { requestTo, serverFor } = require('./_support/loopbackServer.cjs');
const access = require('../src/services/offersPartnerAccess');
const { boundIssuingAgentAssertionHeaders } = require('../src/attribution/issuingAgentAssertion');
const original = { ...process.env };
const service = 'ak_live_' + 'f'.repeat(64);
const auth = 'https://auth.partner.invalid';
const backend = 'http://backend.partner.invalid';
Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false',
  PIVOTA_API_KEY: service, PIVOTA_API_BASE: backend, INVOKE_AUTH_BYPASS_IN_TEST: '0',
  CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
  AGENT_AUTH_INTROSPECT_URL: auth + '/agent/internal/auth/introspect', AGENT_AUTH_INTROSPECT_INTERNAL_KEY: 'test',
  GET_OFFERS_VARIANT_ID: 'on', GET_OFFERS_PARTNER_INPUT: 'authenticated', ISSUING_AGENT_ASSERTION_SECRET: 'mock-assertion-secret',
  LIVE_LANE_STOP: '1', UCP_LIVE_OFFER_READ: 'off', GET_OFFERS_LIVE_CART: 'off',
});
const keyA = 'ak_live_' + 'a'.repeat(64);
const keyB = 'ak_live_' + 'b'.repeat(64);
const partners = new Map([[keyA, 'agent_aaaaaaaa'], [keyB, 'agent_bbbbbbbb']]);
const invoke = { auth_mode: 'api_key', auth_source: 'x-agent-api-key', surface: 'mcp',
  introspect_auth_source: 'api_keys', agent_id: partners.get(keyA) };
const sig = 'sig_' + 'a'.repeat(32);
const wire = [];
let catalogReply;
nock.disableNetConnect();
nock.enableNetConnect('127.0.0.1');
nock(auth).persist().post('/agent/internal/auth/introspect').reply(200, (_, body) => ({
  valid: partners.has(body.api_key), agent_id: partners.get(body.api_key), is_active: true, auth_source: 'api_keys',
}));
nock(backend).persist().post('/agent/shop/v1/invoke').reply(function (_, body) {
  const token = this.req.headers[access.HEADER.toLowerCase()];
  wire.push({ body, token });
  if (catalogReply) return [200, catalogReply];
  return [200, { status: 'success', offers: [], subject_resolution: { by: body.payload.gtin ? 'gtin' : 'product_url', status: 'unresolved' } }];
});
const app = require('../src/server');
test.after(() => {
  nock.cleanAll();
  nock.enableNetConnect();
  process.env = original;
});
function rpc(key, args) {
  const request = requestTo(serverFor(app)).post('/mcp').set('Accept', 'application/json, text/event-stream');
  if (key) request.set('X-Agent-API-Key', key);
  return request.send({ jsonrpc: '2.0', id: 1, method: args ? 'tools/call' : 'tools/list',
    ...(args ? { params: { name: 'get_offers', arguments: args } } : {}) });
}

for (const patch of [null, { synthetic: true }, { auth_replayed: true }, { auth_degraded: true },
  { auth_mode: 'test_bypass' }, { ambiguous_credentials: true }, { introspect_auth_source: 'emergency_fallback' },
  { introspect_auth_source: 'configured_service_key' }, { introspect_auth_source: 'internal_trusted_key' },
  { agent_id: 'agent_url_d_aaaaaaaaaaaaaaaa' }, { surface: 'public_read' }]) {
  test('unauthorized caller cannot enter partner input scope ' + JSON.stringify(patch), () => {
    const ctx = patch && { ...invoke, ...patch };
    access.withVerifiedCaller(ctx, null, () => assert.equal(access.enabled(), false));
  });
}

test('a registered OAuth partner requires a verified binding, independent of tool arguments', () => {
  const oauth = { surface: 'mcp', auth_mode: 'mcp_oauth', auth_source: 'mcp_oauth_bearer',
    oauth_issuer: 'https://issuer.invalid', oauth_client_id: 'client' };
  for (const [profile, allowed] of [[{}, false], [{ agent: invoke.agent_id }, true],
    [{ agent: invoke.agent_id, mode: 'off' }, false], [{ agent: invoke.agent_id, urlPilot: true }, false]]) {
    access.withVerifiedCaller(oauth, profile, () => assert.equal(access.enabled(), allowed));
  }
});

test('overlapping requests never inherit another verified identity or a prior grant', async () => {
  await Promise.all([invoke, null, { ...invoke, agent_id: partners.get(keyB) }].map(ctx =>
    access.withVerifiedCaller(ctx, null, async () => {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(access.enabled(), !!ctx);
      assert.equal(access.matchesCaller(invoke), ctx === invoke);
    })));
  assert.equal(access.enabled(), false);
});

for (const args of [{ gtin: '4006381333931' }, { product_url: 'https://shop.invalid/products/one' }]) {
  test('both independent authenticated API partners see and use ' + Object.keys(args)[0], async () => {
    for (const [key, agent] of partners) {
      const list = await rpc(key);
      assert.equal(list.status, 200);
      assert.match(list.headers['cache-control'], /no-store/);
      const offered = list.body.result.tools.find(t => t.name === 'get_offers');
      assert.ok(offered.inputSchema.properties[Object.keys(args)[0]]);
      const n = wire.length;
      const response = await rpc(key, args);
      assert.equal(response.body.result.isError, undefined, JSON.stringify(response.body));
      assert.equal(wire.length, n + 1);
      const { token, body } = wire.at(-1);
      assert.match(token, /^v2\./);
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      assert.equal(claims.sub, agent);
      assert.equal(claims.op, access.OP);
      assert.equal(claims.p, '/agent/shop/v1/invoke');
      assert.equal(claims.bh, require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex'));
      assert.equal(JSON.stringify(response.body).includes(token), false);
    }
  });
}

test('service, anonymous and spoofed callers cannot reach partner lookup after warm access', async () => {
  const n = wire.length;
  const list = await rpc(service);
  const offered = list.body.result.tools.find(t => t.name === 'get_offers');
  assert.equal(offered.inputSchema.properties.gtin, undefined);
  for (const key of [null, service]) {
    for (const args of [{ gtin: '4006381333931' }, { product_url: 'https://shop.invalid/products/one', agent_id: invoke.agent_id }]) {
      const response = await rpc(key, args);
      assert.ok(response.status >= 400 || response.body.result?.isError || response.body.error);
    }
  }
  assert.equal(wire.length, n);
  await rpc(service, { product_id: sig });
  assert.equal(wire.length, n + 1);
  assert.equal(wire.at(-1).token, undefined);
});

test('a missing signer and the off switch both close the authenticated path', async () => {
  const n = wire.length;
  const secret = process.env.ISSUING_AGENT_ASSERTION_SECRET;
  try {
    delete process.env.ISSUING_AGENT_ASSERTION_SECRET;
    await rpc(keyA, { gtin: '4006381333931' });
    process.env.ISSUING_AGENT_ASSERTION_SECRET = secret;
    process.env.GET_OFFERS_PARTNER_INPUT = 'off';
    await rpc(keyA, { gtin: '4006381333931' });
    assert.deepEqual(boundIssuingAgentAssertionHeaders({ op: access.OP, invokeContext: invoke,
      method: 'POST', url: backend + '/agent/shop/v1/invoke', rawBody: '{}' }), {});
    assert.equal(wire.length, n);
  } finally {
    process.env.ISSUING_AGENT_ASSERTION_SECRET = secret;
    process.env.GET_OFFERS_PARTNER_INPUT = 'authenticated';
  }
});

// Run the selection checks through the real MCP tool, with each partner independently.
for (const [name, args, by] of [
  ['GTIN', { gtin: '4006381333931' }, 'gtin'],
  ['URL', { product_url: 'https://shop.invalid/products/serum?variant=411' }, 'product_url'],
  ['explicit ID', { product_id: sig, variant_id: '411' }, null],
]) {
  test(name + ' keeps the correct SKU across both authenticated partners', async () => {
    const exact = {
      offer_id: 'exact', merchant_id: 'shop_one', price: 19.99, currency: 'USD', in_stock: true,
      source: { type: 'external_seed', variant_match: 'exact', variant_id: '411' },
      execution_spec: { variant_id: '411', cart_url: 'https://shop.invalid/cart/411:1' },
    };
    const cheaper = {
      ...exact, offer_id: 'other', price: 1.23,
      source: { ...exact.source, variant_id: '522' },
    };
    catalogReply = {
      status: 'success', input: { product_id: sig, sku_id: by === 'product_url' ? null : '411' },
      offers: [cheaper, exact],
      ...(by ? { subject_resolution: { by, status: 'resolved' } } : {}),
    };
    try {
      for (const key of partners.keys()) {
        const r = await rpc(key, { ...args, market: 'US' });
        const result = r.body.result;
        assert.ok(result && !result.isError);
        const out = result.structuredContent ?? JSON.parse(result.content[0].text);
        assert.equal(out.metadata.offer_count, 1);
        assert.equal(out.best_offer.value.price, 19.99);
        assert.equal(out.signals[0].value.execution_spec.variant_id, '411');
        assert.equal(Boolean(wire.at(-1).token), Boolean(by));
      }
    } finally {
      catalogReply = undefined;
    }
  });
}
