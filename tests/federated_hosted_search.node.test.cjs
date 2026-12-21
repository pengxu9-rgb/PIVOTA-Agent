'use strict';

// Real signed native MCP requests. Stub the two search sources independently
// so no Shopify credential, seller request or external issuer is required.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');
const identity = require('../src/services/mcpPurchaseIdentity');

test('federation follows the verified buyer and rechecks exclusions on shared primary hits', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const issuer = 'https://issuer.example';
  const resource = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef';
  const client = 'mcpc_catalog_host';
  const held = holdLoopbackPort();
  t.after(() => held.server.close());
  const invoke = 'http://127.0.0.1:' + held.port;
  const original = process.env;
  const internalKey = 'ak_' + require('node:crypto').randomBytes(32).toString('hex');
  process.env = {
    ...original, NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', COMMERCE_READ_CACHE_ENABLED: '1', COMMERCE_READ_CACHE_TTL_MS: '300000', SELF_INVOKE_BASE: invoke,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: internalKey,
    AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: 'agent_2222222222222222',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource, MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: issuer, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: issuer, MCP_PURCHASE_RESOURCE: resource,
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, agent, 'HOST']]), MCP_PURCHASE_AGENT_KEY_HOST: 'purchase-fixture',
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'gemini', 'discovery', 60]]),
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
  };
  for (const setting of ['PUBLIC_READ_MCP_ENABLED', 'RECALL_SERVE_AGENT_IDS', 'MCP_CATALOG_OAUTH_CLIENT_IDS',
    'MCP_PURCHASE_CLIENT_ID', 'MCP_PURCHASE_AGENT_ID', 'MCP_PURCHASE_AGENT_KEY', 'SHOPIFY_GLOBAL_CATALOG_LANE']) {
    delete process.env[setting];
  }
  nock.disableNetConnect();
  let server;
  t.after(() => {
    server?.close();
    resetDefaultGlobalCatalogServe();
    nock.cleanAll();
    nock.enableNetConnect();
    process.env = original;
  });
  const calls = [];
  const db = require('../src/db');
  const prior = db.queryWithBudget;
  let allowed = true, checks = 0;
  db.queryWithBudget = async (sql, [domains]) => {
    assert.match(sql, /seller_exclusion_for_row/);
    checks++;
    return { rows: domains.map((domain, i) => ({ n: i + 1, allowed })) };
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://catalog.shopify.com/api/ucp/mcp');
    const body = JSON.parse(options.body);
    calls.push({ headers: options.headers, params: body.params });
    if (body.params.arguments.catalog.query === 'Frostvale Face Serum • #03 Plum') {
      return Response.json({ result: { structuredContent: { ucp: { status: 'success' }, products: [{
        id: 'gid://shopify/p/variantprobe', title: 'Face Serum', variants: ['#03 Peach', '#03 Plum', '#30 Plum'].map((shade, i) => ({
          id: 'gid://shopify/ProductVariant/' + (500 + i), title: shade,
          seller: { name: 'Frostvale', domain: 'store.example.com' },
          url: 'https://store.example.com/products/serum?variant=' + (500 + i),
          price: { amount: 1480, currency: 'USD' }, availability: { available: true },
        })),
      }] } } });
    }
    return Response.json({ result: { structuredContent: { ucp: { status: 'success' }, products: [{
      id: 'gid://shopify/p/probe', title: 'Garden Tray', variants: [{
        id: 'gid://shopify/ProductVariant/42',
        url: 'https://store.example.com/products/tray?variant=42', seller: { name: 'Garden', domain: 'store.example.com' },
        title: 'Tray', price: { amount: 2500, currency: 'USD' }, availability: { available: true },
      }],
    }] } } });
  };
  t.after(() => { globalThis.fetch = realFetch; db.queryWithBudget = prior; });
  delete process.env.SHOPIFY_CATALOG_CLIENT_ID;
  delete process.env.SHOPIFY_CATALOG_CLIENT_SECRET;
  process.env.MCP_FEDERATED_DISCOVERY_AGENT_IDS = agent;
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  const primary = nock(invoke).post('/agent/shop/v1/invoke')
    .matchHeader('x-api-key', internalKey).reply(200, {
      success: true, status: 'success', products: [{ product_id: 'sig_probe', merchant_id: 'm1',
        title: 'Base item', price: 10, currency: 'USD', destination_url: 'https://base.example/p/tray' }],
    });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const token = await new SignJWT({ iss: issuer, aud: resource, sub: 'fixture_buyer', jti: 'fixture',
    client_id: client, scope: 'pivota.discovery', token_type: 'access' })
    .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
    .setExpirationTime('5m').sign(privateKey);
  async function rpc(method, args) {
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
      .set('Authorization', 'Bearer ' + token).send({ jsonrpc: '2.0', id: 1, method,
        ...(args ? { params: { name: 'search_catalog', arguments: args } } : {}) }).expect(200);
    const result = response.body.result;
    assert.notEqual(result?.isError, true, JSON.stringify(result?.content || []).slice(0,200));
    assert.equal(identity.catalogAgentId(), null);
    if (!args) return result.tools.find(t => t.name === 'search_catalog').inputSchema.properties;
    return result.structuredContent || JSON.parse(result.content[0].text);
  }
  const args = { query: 'garden tray', market: 'US', currency: 'USD', page_size: 5 };
  assert((await rpc('tools/list')).store_domain);
  const first = await rpc('tools/call', args);
  assert.equal(first.shopify_catalog_results?.[0]?.catalog_variants[0].shopify_variant_id, 'gid://shopify/ProductVariant/42');
  assert.equal(first.products[0].title, 'Base item');
  assert.equal(first.metadata.discovery.partial, false);
  allowed = false;
  assert.equal((await rpc('tools/call', args)).shopify_catalog_results, undefined);
  assert.equal(checks, 2);
  delete process.env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  assert.equal((await rpc('tools/list')).store_domain, undefined);
  assert.equal((await rpc('tools/call', args)).shopify_catalog_results, undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.arguments.catalog.query, 'garden tray');
  assert.doesNotMatch(JSON.stringify(calls), /fixture_buyer|purchase-fixture|catalog-service-fixture|Bearer|mcpc_catalog_host/);
  primary.done();

  // Exercise the real private primary hop, with synthetic upstreams. A
  // literal miss can consult its provider before the final result is sent.
  process.env.SELF_INVOKE_BASE = 'http://127.0.0.1:' + server.address().port;
  process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '1';
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  allowed = true;
  const upstream = nock('https://backend.example').persist()
    .post('/agent/v2/products/search').query(true).reply(200, { status: 'success', success: true, products: [], total: 0 });
  const exact = { query: 'Frostvale Face Serum • #03 Plum', page_size: 5, market: 'US' };
  const hit = await rpc('tools/call', exact);
  assert.equal(hit.metadata?.search_decision?.catalog_match, 'specific_miss');
  assert.equal(hit.metadata?.search_decision?.decision_locked, undefined);
  assert.equal(hit.metadata?.discovery?.returned, 1);
  const list = hit.shopify_catalog_results[0];
  assert.deepEqual(list.catalog_variants.map(o => o.title), ['#03 Plum']);
  assert.equal(list.price_is_informational, true);
  assert.equal(hit.reply ?? null, null);
  assert.equal(hit.clarification, undefined);
  assert.equal(calls.length, 3);
  allowed = false;
  assert.equal((await rpc('tools/call', exact)).shopify_catalog_results, undefined);
  assert.equal(calls.length, 4);
  const broad = await rpc('tools/call', { ...exact, query: 'Steel vessel' });
  assert.equal(broad.shopify_catalog_results, undefined);
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(calls), /fixture_buyer|purchase-fixture|catalog-service-fixture|Bearer|mcpc_catalog_host/);
  assert.equal(JSON.stringify(calls).includes(internalKey), false);
  // A literal scoped lookup can only reach the named store after
  // preflight. Deny it here so no seller connection can be attempted.
  const beforeScope = checks;
  const scoped = await rpc('tools/call', { ...exact, store_domain: 'store.example.com' });
  assert.equal(checks, beforeScope + 1);
  assert.equal(scoped.shopify_catalog_results, undefined);
  assert.deepEqual(scoped.products, []);
  assert.equal(calls.length, 4);
  upstream.done();
});
