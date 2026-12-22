'use strict';

// Real signed /mcp requests, local issuer keys, in-process mocked search hops.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo, serverFor } = require('./_support/loopbackServer.cjs');
const bridge = require('../src/services/mcpPurchaseIdentity');
const held = holdLoopbackPort();
const base = 'http://127.0.0.1:' + held.port;
const issuer = 'https://issuer.example';
const resource = 'https://commerce.example/mcp';
const agent = 'agent_0123456789abcdef';
const second = 'agent_1123456789abcdef';
const chat = 'mcpc_primary';
const other = 'mcpc_other';
const config = {
  MCP_PURCHASE_CLIENT_ID: chat, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-only-fixture',
  MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[other, second, 'OTHER']]), MCP_PURCHASE_AGENT_KEY_OTHER: 'secondary-fixture',
  MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: issuer, MCP_PURCHASE_RESOURCE: resource,
  MCP_CATALOG_OAUTH_CLIENT_IDS: [chat, other].join(','), RECALL_SERVE_AGENT_IDS: agent,
  MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'chatgpt', 'discovery', 120], [second, 'gemini', 'discovery', 120]]),
};
const grant = (client_id, changes) => ({
  iss: issuer, aud: resource, sub: 'buyer', jti: 'fixture', client_id, scope: 'pivota.discovery', token_type: 'access', ...changes,
});
let app, sign, lane;
const upstream = { success: true, status: 'success', products: [{ product_id: 'sig_probe', title: 'Probe',
  merchant_id: 'm1', currency: 'USD', price: 10, destination_url: 'https://shop.example/p/tray' }] };

test.before(async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'local', alg: 'RS256' };
  sign = claims => new SignJWT(claims).setIssuedAt().setNotBefore('0s').setExpirationTime('5m')
    .setProtectedHeader({ alg: key.alg, kid: key.kid }).sign(privateKey);
  Object.assign(process.env, config, {
    NODE_ENV: 'test', MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource,
    MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: issuer, jwks: { keys: [key] }, algs: [key.alg] }]),
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: 'ak_' + require('node:crypto').randomBytes(32).toString('hex'),
    AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: 'agent_2222222222222222',
    AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789',
    PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789', SELF_INVOKE_BASE: base,
    COMMERCE_READ_CACHE_ENABLED: '1', INVOKE_AUTH_BYPASS_IN_TEST: '0',
  });
  delete process.env.PUBLIC_READ_MCP_ENABLED;
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
  app = serverFor(require('../src/server'));
  lane = require('./_support/laneAnswers.cjs').recordLaneAnswers(app);
});
test.beforeEach(() => Object.assign(process.env, config));
test.afterEach(() => nock.cleanAll());
test.after(() => { held.server.close(); app?.close(); nock.enableNetConnect(); });

async function rpc(claims, query, headers = {}) {
  const result = await requestTo(app).post('/mcp').set('Host', 'commerce.example')
    .set('Authorization', 'Bearer ' + await sign(claims)).set(headers)
    .send({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'search_catalog', arguments: { query, market: 'US' } } }).expect(200);
  const wire = result.body.result;
  assert.doesNotMatch(JSON.stringify(wire), /purchase-only-fixture|secondary-fixture|catalog-service-fixture/);
  assert.equal(JSON.stringify(wire).includes(process.env.PIVOTA_API_KEY), false);
  return wire?.structuredContent || JSON.parse(wire?.content?.[0]?.text || '{}');
}

function searches() {
  return nock(base).persist().post('/agent/shop/v1/invoke')
    .matchHeader('x-api-key', process.env.PIVOTA_API_KEY)
    .reply(function () {
      for (const name of ['x-pivota-purchase-oauth','x-agent-user-jwt','x-buyer-ref']) {
        assert.equal(this.req.headers[name], undefined);
      }
      return [200, upstream];
    });
}

test('one catalog can serve a listed host and an unenrolled host concurrently without crossing identities', async () => {
  searches();
  const [yes, no] = await Promise.all([rpc(grant(chat), 'tray'), rpc(grant(other), 'tray')]);
  assert.equal(yes.contract, 'pivota.search_results.v1', JSON.stringify(yes).slice(0, 300));
  assert.equal(no.contract, undefined);
  assert.equal(no.products[0].title, 'Probe');
  assert.equal(bridge.catalogAgentId(), null);
  process.env.RECALL_SERVE_AGENT_IDS = second;
  assert.equal((await rpc(grant(other, { scope: 'pivota.checkout' }), 'tray')).contract, 'pivota.search_results.v1');
  assert.equal((await rpc(grant(chat), 'tray')).contract, undefined);
});

test('no new output on an unregistered or disabled host, or with only one allowlist', async () => {
  searches();
  delete process.env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  assert.equal((await rpc(grant(chat), 'tray A')).products[0].title, 'Probe');
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = chat + '_wrong';
  assert.equal((await rpc(grant(chat), 'tray B')).contract, undefined);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = chat;
  delete process.env.RECALL_SERVE_AGENT_IDS;
  assert.equal((await rpc(grant(chat), 'tray C')).contract, undefined);
  process.env.RECALL_SERVE_AGENT_IDS = agent;
  process.env.MCP_AGENT_ROLLOUT_JSON = JSON.stringify([[agent, 'chatgpt', 'off', 60]]);
  assert.equal((await rpc(grant(chat), 'tray D')).error.code, 'OPERATION_NOT_ALLOWED');
});

test('verified hosted registration is a source selector only, never authority to pay', async () => {
  const { servedAgentIdOf } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const context = { door: 'mcp', outcome: { mode: 'oauth', claims: grant(chat) },
    session: { user_ref: 'buyer', identity_source: 'mcp_oauth', identity_diagnostics: { verified: true } },
    req: { body: { method: 'tools/call', params: { name: 'search_catalog' } }, headers: { authorization: 'Bearer fixture' } } };
  function check(c, expected) {
    return bridge.withPurchaseIdentity(c, session => {
      assert.equal(bridge.catalogAgentId(), expected);
      const source = { auth_mode: 'mcp_oauth', hostedAgentId: bridge.catalogAgentId };
      assert.equal(servedAgentIdOf(source), expected);
      assert.equal(servedAgentIdOf({ ...source, auth_degraded: true }), null);
      assert.equal(servedAgentIdOf({ ...source, agent_id: agent }), null);
      assert.equal(servedAgentIdOf({ ...source, hostedAgentId: agent }), null);
      assert.equal(bridge.recentOrdersAllowed(), false);
      assert.deepEqual(bridge.purchaseHeaders(() => assert.fail()), {});
      assert.equal(session.hosted_purchase, undefined);
    }, config);
  }
  check(context, agent);
  for (const patch of [{ sub: 'mcpguest_demo' }, { sub: ' mcpguest_demo ' }, { aud: 'other' }, { iss: 'other' }, { scope: 'unrelated' },
    { token_type: 'refresh' }, { client_id: 'unregistered' }, { jti: null }]) {
    check({ ...context, outcome: { mode: 'oauth', claims: grant(chat, patch) } }, null);
  }
  check({ ...context, req: { ...context.req, syntheticCaller: {} } }, null);
  check({ ...context, req: { ...context.req, headers: { ...context.req.headers, 'x-api-key': 'mixed' } } }, null);
  check({ ...context, door: 'ucp' }, null);
});

test('listed hosted search propagates a primary auth failure without fallback cards', async () => {
  nock(base).post('/agent/shop/v1/invoke').reply(401, { error: 'UNAUTHORIZED' });
  const result = await rpc(grant(chat), 'denial case');
  assert.equal(result.error?.code, 'CATALOG_ACCESS_DENIED');
  assert.equal(result.contract, undefined);
  assert.equal(result.results, undefined);
});

function loopback(t, routing, lookup) {
  const settings = {
    SELF_INVOKE_BASE: 'http://127.0.0.1:' + app.address().port,
    MCP_GENERAL_CATALOG_SEARCH_ENABLED: routing, AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED: lookup,
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
}

test('a hot rollback drops the plain listing even if the upstream still supplies it', async t => {
  loopback(t, '1', '1');
  delete process.env.RECALL_SERVE_AGENT_IDS;
  const query = 'Cobalt Water Bottle';
  const canonical_url = 'https://shop.example/product/bottle';
  const calls = nock('https://backend.example').post('/agent/v2/products/search').query(true).twice()
    .reply(200, { status: 'success', success: true, products: [
      { product_id: 'bottle', canonical_title: query, canonical_url, merchant_domain: 'shop.example',
        provenance: { source_type: 'external_seed', connector: 'external' },
        offers: [{ merchant_id: 'm1', price: 12, currency: 'USD' }] },
    ], total: 1 });
  assert.equal((await rpc(grant(chat), query)).products[0].canonical_url, canonical_url);
  process.env.AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED = '0';
  const result = await rpc(grant(chat), query);
  calls.done();
  assert.equal(lane.last.metadata?.primary_lane, 'general_catalog');
  assert.equal(result.products?.[0]?.product_id, 'bottle');
  assert.equal(result.products[0].merchant_domain, undefined);
  assert.equal(JSON.stringify(result).includes(canonical_url), false);
  assert.deepEqual(await rpc(grant(chat), query), result, 'same configuration can reuse the safe response');
});

test('signed-in product names reach the general index with the service credential on two hosted clients', async t => {
  loopback(t, '1', '1');
  for (const [i, [query, title, brand, observed]] of [
    ['Silicone Jelly Roller – Rolling Pin with Contoured Handles'],
    ['Fiskars FiberComp Trowel', 'FiberComp Trowel', 'Fiskars'],
    ['Liquid Blush Serum • #01 Fig', 'Liquid Blush Serum'],
    ['McLaren Senna Jada 1/32', 'Jada McLaren Senna 1/32'],
    ['water bottle'],
    ['Judydoll Liquid Blush Serum', 'Liquid Blush Serum', 'Judydoll'],
    ['Liquid Blush Serum • #02 Plum', 'Liquid Blush Serum', undefined, true],
  ].entries()) {
    await t.test(query + (observed ? ' with observed siblings' : ''), async () => {
      delete process.env.RECALL_SERVE_AGENT_IDS;
      const matches = [];
      nock('https://backend.example').persist().post('/agent/v2/products/search').query(true)
        .reply(function (uri, body) {
          matches.push(body);
          assert.equal(this.req.headers['x-api-key'], process.env.PIVOTA_API_KEY);
          for (const h of ['x-pivota-purchase-oauth', 'x-agent-user-jwt', 'x-buyer-ref', 'x-checkout-token']) {
            assert.equal(this.req.headers[h], undefined);
          }
          const product = { product_id: 'row_' + i, brand, canonical_title: title || query,
            ...(i === 0 ? { canonical_url: 'https://shop.example/product/jelly', merchant_domain: 'shop.example',
              provenance: { source_type: 'external_seed', connector: 'external' } } : {}),
            offers: [{ merchant_id: 'm1', price: 12, currency: 'USD' }],
            ...(observed ? { variant_count: 1, snapshot_id: 'a' } : {}),
            variants: [{ variant_id: 'v1', ...(observed ? { snapshot_id: 'a' } : {}),
              variant_attributes: { title: observed ? '#02 Plum' : '#01 Fig', ...(observed ?
                { selected_options: [{ name: 'Shade', value: '#02 Plum' }] } : {}) } }] };
          return [200, { status: 'success', success: true, products: [
            { ...product, product_id: 'other', canonical_title: 'Blush Powder', brand: 'Other' }, product,
          ], total: 2 }];
        });
      const result = await rpc(grant(i % 2 ? chat : other), query);
      nock.cleanAll();
      assert.equal(matches[0]?.query, query, JSON.stringify(result).slice(0, 200));
      assert.equal(matches[0].market, 'US');
      assert.equal(matches[0].catalog_surface, 'all');
      assert.equal(matches[0].max_price, undefined);
      assert.equal(matches[0].price_max, undefined);
      assert.equal(matches.length, 1);
      // A literal match can avoid generic expansion while remaining unresolved.
      if (query.includes('#01')) assert.notEqual(result.metadata?.search_decision?.catalog_match, 'named');
      if (observed) assert.equal(result.metadata?.search_decision?.catalog_match, 'named');
      if (i === 0) {
        assert.equal(result.products[0]?.canonical_url, 'https://shop.example/product/jelly');
        assert.equal(result.products[0]?.merchant_domain, 'shop.example');
      }
      assert.equal(lane.last.metadata?.primary_lane, 'general_catalog');
      assert.equal(lane.last.metadata?.primary_retrieval_contract, 'agent_v2');
      assert.equal(result.products?.[0]?.product_id, 'row_' + i, JSON.stringify(result).slice(0, 350));
    });
  }
});

test('literal buyer product intent on the signed general lane precedes implicit beauty classification', async t => {
  loopback(t, '1', '0');
  delete process.env.RECALL_SERVE_AGENT_IDS;
  for (const [query, products, decision, match] of [
    ['Frostvale Liquid Blush Serum', [], 'empty', 'specific_miss'],
    ['Frostvale Face Serum • #03 Plum', [], 'empty', 'specific_miss'],
    ['Frostvale Liquid Blush Serum • #03 Plum', [
      { title: 'Liquid Blush Serum', brand: 'Frostvale' }, { title: 'Plum Lip Balm', brand: 'Frostvale' },
      { title: 'Liquid Blush Serum • #03 Plum', brand: 'Meadowvale' },
    ], 'empty', 'specific_miss'],
    ['Frostvale Daily Face Serum', [{ title: 'Daily Face Serum', brand: 'Frostvale' }], 'products_returned', 'named'],
    ['Cobalt Racer 1/32', [{ title: 'Cobalt Racer 1/320' }], 'empty', 'specific_miss'],
    ['Quillcast Night Racer 1/32', [{ title: 'Night Racer Quillcast 1/32' }], 'products_returned', 'named'],
    ['Steel vessel', [{ title: 'Replacement lid for steel vessel' }], 'clarify', undefined],
  ]) {
    await t.test(query, async () => {
      const requests = [];
      nock('https://backend.example').persist().post('/agent/v2/products/search').query(true)
        .reply((uri, body) => {
          requests.push(body);
          return [200, { success: true, status: 'success', products: products.map((p, i) => ({
            canonical_title: p.title, brand: p.brand, product_id: 'sku_' + i,
            offers: [{ merchant_id: 'm1', currency: 'USD', price: 21 }],
          })), total: products.length }];
        });
      const result = await rpc(grant(other), query);
      nock.cleanAll();
      const meta = lane.last.metadata;
      assert.equal(result.metadata?.search_decision?.catalog_match, match, 'the partner is told whether the named product matched');
      const summary = JSON.stringify({ requests: requests.map(r => [r.query, r.catalog_surface]),
        status: result.status, success: result.success, products: result.products?.map(p => p.title),
        error: result.error, primary: meta?.primary_lane, final: meta?.search_decision?.final_decision,
        locked: meta?.search_decision?.decision_locked, match: meta?.search_decision?.catalog_match,
        why: meta?.search_decision?.query_class, quality: meta?.primary_quality_gate_passed });
      assert.equal(requests[0]?.query, query, summary);
      assert.equal(requests[0]?.catalog_surface, 'all', summary);
      assert.equal(meta?.primary_lane, 'general_catalog', summary);
      assert.notEqual(meta?.search_decision?.decision_locked, true, summary);
      assert.equal(meta?.search_decision?.final_decision, decision, summary);
      assert.equal(meta?.search_decision?.catalog_match, match, summary);
      assert.equal(result.products?.length, decision === 'products_returned' ? 1 : 0, summary);
      const { primaryAllowsSupplement } = await import('../mcp-server/src/catalogPrimaryDecision.js');
      assert.equal(primaryAllowsSupplement(lane.last), Boolean(match), summary);
      if (match) assert.equal(result.reply ?? null, null);
      if (decision === 'empty') {
        assert.equal(result.clarification, undefined);
        assert.equal(result.status, 'success', summary);
        assert.notEqual(meta.strict_empty, true);
        assert.equal(meta.strict_empty_reason, undefined);
      }
    });
  }
});

test('a signed-in buyer who names a color and size gets that one stored option, only while both switches are on', async t => {
  // Real backend search output. See tests/listed_options.node.test.cjs.
  const { every_combination: product } = require('./fixtures/search_listed_options_v2.json');
  const { listed_options: listed, ...plain } = product;
  delete process.env.RECALL_SERVE_AGENT_IDS;
  for (const [routing, body, query, match, options] of [
    ['1', product, 'Harbor Tee Black Medium', 'named', true],
    ['1', plain, 'Harbor Tee Black M', undefined, false],
    ['1', product, 'Harbor Tee Black XL', undefined, true],
    ['0', product, 'Harbor Tee M Black', undefined, false],
  ]) {
    await t.test([routing, query, body === product ? 'with' : 'without', 'the list'].join(' '), async t => {
      loopback(t, routing, '0');
      nock('https://backend.example').persist().post('/agent/v2/products/search').query(true)
        .reply(200, { status: 'success', success: true, products: [body], total: 1 });
      const result = await rpc(grant(other), query);
      nock.cleanAll();
      const text = JSON.stringify(result);
      assert.equal(text.includes('listed_options'), false);
      assert.equal(result.metadata?.search_decision?.catalog_match, match, text.slice(0, 600));
      if (routing === '1') {
        const row = result.products.find(p => p.title === 'Harbor Tee');
        assert.equal(row.variants.length, 4);
        assert.deepEqual(row.variants[1].selected_options, options
          ? [{ name: 'Color', value: 'Black' }, { name: 'Size', value: 'M' }] : undefined);
        assert.equal(row.variant_count, undefined);
      } else assert.equal(text.includes('selected_options'), false);
    });
  }
});

test('the option a signed-in buyer names stays on the card past the first 8 variants', async t => {
  const { over_the_display_cap: product } = require('./fixtures/search_listed_options_v2.json');
  delete process.env.RECALL_SERVE_AGENT_IDS;
  loopback(t, '1', '0');
  nock('https://backend.example').persist().post('/agent/v2/products/search').query(true)
    .reply(200, { status: 'success', success: true, products: [product], total: 1 });
  const result = await rpc(grant(other), 'Harbor Tee Shade 13 M');
  nock.cleanAll();
  assert.equal(result.metadata?.search_decision?.catalog_match, 'named');
  const row = result.products.find(p => p.title === 'Harbor Tee');
  assert.equal(row.variants.length, 8);
  assert.equal(row.variants[0].variant_id, product.variants[0].variant_id);
  assert.deepEqual(row.variants.at(-1).selected_options, [{ name: 'Color', value: 'Shade 13' }, { name: 'Size', value: 'M' }]);
  assert.equal(row.variants.at(-1).variant_id, '41000000000026');
  assert.equal(row.offers.at(-1).variant_id, '41000000000026');
});
