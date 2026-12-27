'use strict';

// Signed /mcp requests with a local issuer and separate primary and Shopify fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('Malay wording changes only the eligible tester’s Singapore Shopify lookup', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_MALAY_AGENT_ID';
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
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SEARCH_BUDGET_REQUIRE_MARKER: '1',
  };
  nock.disableNetConnect();
  const calls = [];
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    async search(args) {
      calls.push(args);
      return [{ id: 'gid://shopify/p/example', title: 'Supplement', variants: [{
        id: 'gid://shopify/ProductVariant/42', url: 'https://store.example/products/example',
        seller: { domain: 'store.example' }, title: 'Single', price: { amount: 550, currency: 'SGD' },
        availability: { available: true },
      }] }];
    },
  });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async (sub, scope = 'pivota.checkout pivota.account') => {
    const token = await new SignJWT({ iss, aud, sub, scope,
      client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };

  const mine = await auth(tester), other = await auth('other_account'), direct = { 'X-Agent-API-Key': key };
  const ms = 'berus gigi buluh', en = 'bamboo toothbrush';
  async function check(headers, expected, { query = ms, withdraw } = {}) {
    const input = { query, market: 'SG', page: 1, page_size: 5 };
    const before = calls.length;
    let primary;
    const upstream = nock(invoke).post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
      .reply(200, (_uri, body) => {
        primary = body;
        withdraw?.();
        return { success: true, status: 'success', products: [], total: 0 };
      });
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: input } })
      .expect(200);
    upstream.done();
    assert.equal(primary.operation, 'find_products_multi');
    assert.deepEqual(primary.payload.search, input);
    const result = response.body.result;
    assert.notEqual(result.isError, true);
    const answer = JSON.parse(result.content[0].text);
    assert.deepEqual(answer.products, []);
    assert.equal(calls.length - before, expected ? 1 : 0);
    if (expected) {
      const sent = calls[before];
      assert.deepEqual([sent.query, sent.market, sent.currency], [expected, 'SG', 'SGD']);
      assert.doesNotMatch(JSON.stringify(sent), /fixture|other_account|pivota\.|Bearer|ak_live_|agent_|mcpc_/);
    }
    if (!expected || withdraw) {
      assert.equal(answer.shopify_catalog_results, undefined);
      assert.equal(answer.shopify_catalog_note, undefined);
    } else {
      assert.equal(answer.shopify_catalog_results.length, 1);
      assert.equal(answer.shopify_catalog_results[0].title, 'Supplement');
      assert.equal(/English translation/i.test(answer.shopify_catalog_note), expected !== query);
      assert.doesNotMatch(answer.shopify_catalog_note, /bamboo toothbrush|waterproof backpack|fixture_tester/i);
    }
  }

  await check(mine, ms);
  process.env[flag] = agent;
  await check(mine, en);
  await check(mine, '25 L waterproof backpack', { query: 'beg galas kalis air 25 L' });
  // Change the lane after dispatch, then check an unknown mode without
  // starting a real background search in the fixture.
  await check(mine, en, { withdraw: () => { process.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'shadow'; } });
  process.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'unexpected';
  await check(mine, ms);
  delete process.env.SHOPIFY_GLOBAL_CATALOG_LANE;
  await check(other, null);
  await check(await auth(tester, 'pivota.account'), null);
  await check(direct, null);
  // An independently enrolled direct caller with the same agent ID keeps its own wording.
  process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = agent;
  await check(direct, ms);
  delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
  // The provider has already answered when the primary fixture withdraws eligibility.
  await check(mine, en, { withdraw: () => { process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 60); } });
  await check(mine, null);
  process.env.MCP_CATALOG_TESTERS_JSON = grant();
  await check(mine, en, { withdraw: () => { delete process.env[flag]; } });
  await check(mine, ms);
});
