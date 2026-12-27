'use strict';

// Exercise the signed native registration and the real kernel's HTTP error
// mapping. No seller, issuer or external service is contacted.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('only the active hosted tester receives retry guidance for a failed beauty lookup', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const digest = createHash('sha256').update(JSON.stringify(['search-v1', agent, iss, client, tester])).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const grant = (end = now + 3600) => JSON.stringify([[digest, now - 120, end, true]]);
  const held = holdLoopbackPort();
  const invoke = 'http://127.0.0.1:' + held.port;
  const key = 'ak_live_' + randomBytes(32).toString('hex');
  const original = process.env;
  let server;
  t.after(() => {
    server?.close();
    held.server.close();
    resetDefaultGlobalCatalogServe();
    nock.cleanAll();
    nock.enableNetConnect();
    process.env = original;
  });
  process.env = {
    NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', SELF_INVOKE_BASE: invoke, AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: agent,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: key, COMMERCE_READ_CACHE_ENABLED: '0',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: aud, MCP_OAUTH_AUTHORIZATION_SERVERS: iss,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: iss, MCP_PURCHASE_RESOURCE: aud,
    MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-fixture',
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', MCP_CATALOG_TESTERS_JSON: grant(),
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS: '1',
    SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH: '1',
  };
  nock.disableNetConnect();
  resetDefaultGlobalCatalogServe();
  // A ready supplement may stand in for a real timeout. This 503 must stay an error.
  defaultGlobalCatalogServe({ search: async () => [{ id: 'gid://shopify/p/stick', title: 'Deodorant', variants: [{
    id: 'gid://shopify/ProductVariant/42', url: 'https://store.example/products/stick',
    title: 'Stick', seller: { domain: 'store.example' }, availability: { available: true },
  }] }] });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async (sub, scope = 'pivota.checkout pivota.account') => {
    const token = await new SignJWT({ iss, aud, sub, scope,
      client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };
  const mine = await auth(tester), other = await auth('other_account');
  const input = { query: 'unscented deodorant stick', market: 'US', page: 1, page_size: 5, in_stock_only: true };
  const recallCode = 'BEAUTY_PRIMARY_RECALL_FAILED';
  async function check(headers, expected, { status = 503, errorBody = { code: recallCode, message: 'private-fixture-57014' }, change } = {}) {
    const upstream = nock(invoke).post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
      .reply(status, (_uri, body) => {
        assert.equal(body.operation, 'find_products_multi');
        assert.equal(body.payload.search.in_stock_only, true);
        change?.();
        return { success: false, status: 'failed', products: [], total: 0, error: errorBody };
      });
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: input } })
      .expect(200);
    upstream.done();
    const result = response.body.result;
    if (expected === 'fallback') {
      assert.notEqual(result.isError, true);
      const page = JSON.parse(result.content[0].text);
      assert.equal(page.shopify_catalog_results.length, 1);
      assert.equal(page.metadata.partial, true);
      return;
    }
    assert.equal(result.isError, true);
    const { error } = JSON.parse(result.content[0].text);
    assert.equal(error.code, expected);
    assert.equal(error.retriable, true);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture|57014|BEAUTY_PRIMARY|unscented|fixture_tester|Bearer|ak_live_/);
    if (expected === 'CATALOG_RECALL_FAILED') {
      assert.match(error.message, /try again|retry/i);
      assert.deepEqual(result.structuredContent, { error_code: expected, retriable: true, error });
    } else {
      assert.equal(result.structuredContent, undefined);
    }
  }

  for (const general of ['0', '1']) {
    process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = general;
    await check(mine, 'CATALOG_RECALL_FAILED');
    await check(other, 'MERCHANT_UNAVAILABLE');
    await check({ 'X-Agent-API-Key': key }, 'MERCHANT_UNAVAILABLE');
    // The generic parser can take a nested detail or an uppercase message as the code.
    for (const errorBody of [{ code: 'UNRELATED_OUTAGE' }, { code: 'OTHER', message: recallCode },
      { code: 'OTHER', details: { error: recallCode } }, { message: recallCode }, recallCode]) {
      await check(mine, 'MERCHANT_UNAVAILABLE', { errorBody });
    }
    await check(mine, 'MERCHANT_UNAVAILABLE', { status: 502 });
    await check(mine, 'fallback', { status: 504, errorBody: 'CATALOG_SEARCH_TIMEOUT' });
  }
  const expire = () => { process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 60); };
  const restore = () => { process.env.MCP_CATALOG_TESTERS_JSON = grant(); };
  await check(await auth(tester, 'pivota.account'), 'MERCHANT_UNAVAILABLE');
  await check(mine, 'MERCHANT_UNAVAILABLE', { change: expire });
  await check(mine, 'MERCHANT_UNAVAILABLE', { change: restore });
  await check(mine, 'MERCHANT_UNAVAILABLE', { change: () => { delete process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS; } });
  await check(mine, 'MERCHANT_UNAVAILABLE', { change: () => { process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS = agent; } });
  // A verified client can have an agent ID without an active tester identity.
  // Enabling tester mode during the read must not retroactively qualify that request.
  process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '0';
  await check(await auth(tester, 'pivota.checkout'), 'MERCHANT_UNAVAILABLE', {
    change: () => { process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '1'; },
  });
  await check(mine, 'CATALOG_RECALL_FAILED');
});
