'use strict';

// Real signed native MCP requests. Stub the two search sources independently
// so no Shopify credential, seller request or external issuer is required.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');
const identity = require('../src/services/mcpPurchaseIdentity');

test('Shopify Global Catalog requires both a listed agent and explicit hosted OAuth enrollment on each search', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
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
  process.env = {
    ...original, NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', COMMERCE_READ_CACHE_ENABLED: '1', COMMERCE_READ_CACHE_TTL_MS: '300000', SELF_INVOKE_BASE: invoke,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: 'catalog-service-fixture',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource, MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: issuer, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: issuer, MCP_PURCHASE_RESOURCE: resource,
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, agent, 'HOST']]), MCP_PURCHASE_AGENT_KEY_HOST: 'purchase-fixture',
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'gemini', 'discovery', 60]]),
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
  };
  for (const setting of ['PUBLIC_READ_MCP_ENABLED', 'RECALL_SERVE_AGENT_IDS', 'MCP_CATALOG_OAUTH_CLIENT_IDS',
    'MCP_CATALOG_OAUTH_TESTERS_ONLY', 'MCP_CATALOG_TESTERS_JSON', 'MCP_PILOT_BUYERS_JSON', 'MCP_PURCHASE_CLIENT_ID', 'MCP_PURCHASE_AGENT_ID', 'MCP_PURCHASE_AGENT_KEY', 'SHOPIFY_GLOBAL_CATALOG_LANE', 'SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH']) {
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
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    async search(args) {
      calls.push(args);
      return [{ id: 'gid://shopify/p/example', title: 'Catalog item', variants: [{
        id: 'gid://shopify/ProductVariant/42?shcgid=fixture&shclid=click',
        url: 'https://store.example/products/tray', seller: { domain: 'store.example' },
        title: 'Tray', price: { amount: 2500, currency: 'USD' }, availability: { available: true },
      }] }];
    },
  });
  const primary = nock(invoke).post('/agent/shop/v1/invoke')
    .matchHeader('x-api-key', 'catalog-service-fixture').reply(200, {
      success: true, status: 'success', products: [{ product_id: 'sig_probe', merchant_id: 'm1',
        title: 'Base item', price: 10, currency: 'USD', destination_url: 'https://base.example/p/tray' }],
    });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const token = await new SignJWT({ iss: issuer, aud: resource, sub: 'fixture_buyer', jti: 'fixture',
    client_id: client, scope: 'pivota.discovery', token_type: 'access' })
    .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
    .setExpirationTime('5m').sign(privateKey);
  async function search(expected) {
    const before = calls.length;
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
      .set('Authorization', 'Bearer ' + token).send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'search_catalog', arguments: { query: 'garden tray', market: 'US' } } }).expect(200);
    const result = response.body.result;
    assert.notEqual(result?.isError, true);
    const value = result.structuredContent || JSON.parse(result.content[0].text);
    assert.deepEqual(value.products.map(p => p.title), ['Base item']);
    assert.equal(calls.length - before, expected ? 1 : 0);
    if (expected) {
      assert.equal(value.shopify_catalog_results.length, 1);
      assert.equal(value.shopify_catalog_results[0].source, 'shopify_global_catalog');
      assert.match(value.shopify_catalog_note, /not a quote/);
      assert.equal(calls[before].query, 'garden tray');
      assert.doesNotMatch(JSON.stringify(calls[before]), /fixture_buyer|purchase-fixture|catalog-service-fixture|Bearer/);
    } else {
      assert.equal(value.shopify_catalog_results, undefined);
      assert.equal(value.shopify_catalog_note, undefined);
    }
    assert.equal(identity.catalogAgentId(), null);
  }

  // The same OAuth token and query exercise the shared primary cache. Only
  // the separately enrolled host receives supplemental content.
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client + '_other';
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  await search(true);
  // Named testers only: the same signed-in person, client and agent, now with and without a current grant.
  const now = Math.floor(Date.now() / 1000);
  const hash = (...parts) => require('node:crypto').createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const digest = (...who) => hash('search-v1', ...who);
  const mine = digest(agent, issuer, client, 'fixture_buyer');
  // A purchase pilot is no search tester, in either list.
  const buyer = [hash('buyer-v1', agent, issuer, client, 'fixture_buyer'), now - 60, now + 60, true];
  process.env.MCP_PILOT_BUYERS_JSON = JSON.stringify([buyer]);
  const grants = rows => { process.env.MCP_CATALOG_TESTERS_JSON = typeof rows === 'string' ? rows : JSON.stringify(rows); };
  for (const value of ['1', 'on']) {
    process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = value;
    await search(false);
  }
  for (const refused of [[[digest(agent, issuer, client, 'somebody_else'), now - 60, now + 60, true]],
    [[digest('agent_1123456789abcdef', issuer, client, 'fixture_buyer'), now - 60, now + 60, true]],
    [[mine, now - 120, now - 60, true]], [[mine, now - 60, now + 60, false]], [buyer], 'not json']) {
    grants(refused);
    await search(false);
  }
  grants([[mine, now - 60, now + 60, true]]);
  await search(true);
  // Our own search runs out of time: with the switch the tester gets Shopify's products, anybody else the error.
  const askTimedOut = async () => {
    const timedOut = nock(invoke).post('/agent/shop/v1/invoke').reply(504, { success: false, error: 'CATALOG_SEARCH_TIMEOUT', retriable: true });
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set('Authorization', 'Bearer ' + token)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { query: 'garden hose', market: 'US' } } }).expect(200);
    timedOut.done();
    return JSON.parse(response.body.result.content[0].text);
  };
  assert.equal((await askTimedOut()).error.code, 'CATALOG_SEARCH_TIMEOUT');
  process.env.SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH = '1';
  const beside = await askTimedOut();
  assert.equal(beside.shopify_catalog_results.length, 1);
  assert.deepEqual([beside.products, beside.retriable, beside.metadata.partial], [[], true, true]);
  grants([[digest(agent, issuer, client, 'somebody_else'), now - 60, now + 60, true]]);
  const [callsBefore, refused] = [calls.length, await askTimedOut()];
  assert.equal(refused.error.code, 'CATALOG_SEARCH_TIMEOUT');
  assert.equal(calls.length, callsBefore, 'nobody else causes a request to Shopify');
  delete process.env.SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH;
  delete process.env.MCP_CATALOG_TESTERS_JSON;
  for (const value of ['0', '']) {
    process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = value;
    await search(true);
  }
  delete process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY;
  delete process.env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
  await search(false);
  primary.done();
});
