'use strict';

// Signed /mcp requests with a local issuer and separate primary and Shopify fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeFor } = require('./_support/hostedRankScope.cjs');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('Only one active OAuth subject can move a proven title on a fresh primary page', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID';
  const digest = sub => createHash('sha256').update(JSON.stringify(['search-v1', agent, iss, client, sub])).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const grant = (end = now + 3600, sub = tester) => JSON.stringify([[digest(sub), now - 120, end, true]]);
  const second = grant(now + 3600, 'other_account');
  const held = holdLoopbackPort();
  const invoke = 'http://127.0.0.1:' + held.port;
  const key = 'ak_live_' + randomBytes(32).toString('hex');
  const original = process.env;
  const server = held.server;
  t.after(() => {
    server.close();
    resetDefaultGlobalCatalogServe();
    nock.cleanAll();
    nock.enableNetConnect();
    process.env = original;
  });
  process.env = {
    NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', SELF_INVOKE_BASE: invoke, AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: agent,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: key, COMMERCE_READ_CACHE_ENABLED: '1',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: aud, MCP_OAUTH_AUTHORIZATION_SERVERS: iss,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: iss, MCP_PURCHASE_RESOURCE: aud,
    MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-fixture',
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', MCP_CATALOG_TESTERS_JSON: grant(),
    SHOPIFY_HOSTED_TRIAL_SCOPE_JSON: scopeFor(grant()),
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SEARCH_BUDGET_REQUIRE_MARKER: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: '1', [flag]: agent,
    AURORA_BFF_USE_MOCK: 'true', SERVE_LIVE_MERCHANT_PRICE: 'false',
    PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', PIVOT_BEAUTY_LEGACY_TOOL_SCOPE_RECALL_ENABLED: 'false',
    PIVOT_BEAUTY_PARALLEL_SCOPE_RECALL_ENABLED: 'true', SEARCH_NAMED_KIND: '0',
    SEARCH_BEAUTY_FEWER_LIMITS: '1', FPM_ENFORCE_REQUESTED_PAGE_SIZE: 'true',
  };
  nock.disableNetConnect();
  const calls = [];
  const variants = ['Small', 'Large'].map((title, index) => ({
    id: 'gid://shopify/ProductVariant/' + (42 + index),
    source_id: 'gid://shopify/ProductVariant/' + (42 + index) + '?shcgid=catalog&shclid=click' + index,
    url: 'https://store.example/products/socks?variant=' + (42 + index) + '&shcgid=catalog&shclid=click' + index,
    seller: { domain: 'store.example' }, title, price: { amount: 950, currency: 'USD' },
    availability: { available: true },
  }));
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    now: () => now * 1000,
    async search(args) {
      calls.push(args);
      return [{ id: 'gid://shopify/p/socks', title: 'Black cotton crew socks', variants }];
    },
  });
  // The buyer may lose the grant after both searches start. Change the
  // fixture only at the real primary read, before the final grant check.
  let withdraw;
  let reads = 0;
  let overrides = {};
  const query = async () => ({ rows: [] });
  Object.assign(require('../src/db'), { query, queryWithBudget: query, withClient: undefined });
  const labels = [
    'Moisture Repair Shampoo', 'Repairs and Strengthening Shampoo', 'Repair Shampoo',
    'Delicate Repair Shampoo', 'Balance Shampoo', 'Shampoo Repair', 'Deep Repair Shampoo',
  ];
  require('../src/services/canonicalCatalogSearch').fetchCanonicalChainRows = async () => {
    reads++;
    withdraw?.();
    return labels.map((product_title, i) => ({
      product_title, source_product_id: 'product-' + i, product_key: 'key-' + i,
      merchant_id: 'shop-' + i, category_path: 'beauty/haircare/shampoo', platform: 'external_seed',
      currency: 'USD', list_price: 22, product_image_url: 'https://shop.example/item-' + i + '.jpg',
      merchant_effective_price: 22, availability: 'in_stock', inventory_quantity: 10,
      sku_key: 'SKU-' + i, offer_id: 'offer-' + i,
      canonical_url: 'https://shop.example/product-' + i, offer_mode: 'external_referral',
      offer_readiness_tier: 'referral_only', catalog_track: 'external_referral',
      offer_catalog_track: 'external_referral', readiness_tier: 'referral_only',
      ...(i === 2 ? overrides : {}),
    }));
  };
  server.on('request', require('../src/server'));
  process.env.DATABASE_URL = 'postgres://fixture.invalid';
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async (sub, scope = 'pivota.checkout pivota.account') => {
    const token = await new SignJWT({ iss, aud, sub, scope,
      client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };

  const mine = await auth(tester), other = await auth('other_account'), direct = { 'X-Agent-API-Key': key };

  const trial = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_PRIMARY_TITLE';
  const privateData = /fixture_tester|other_account|purchase-fixture|issuer\.example|Bearer |ak_live_|agent_0123456789abcdef|mcpc_catalog_host|x-pivota-recall|primaryTitle|HOSTED_PRIMARY_TITLE/i;
  const titles = value => value.products.map(row => row.title);
  // Vary the cache key for each fresh read while keeping all seven rows in view.
  let pageSize = 8;
  async function answer(headers, extra = {}) {
    const args = { query: 'repair shampoo', market: 'US', page_size: ++pageSize, page: 1, ...extra };
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'search_catalog', arguments: args } }).expect(200);
    const result = response.body.result;
    assert.notEqual(result?.isError, true, result?.content?.[0]?.text);
    assert.doesNotMatch(JSON.stringify(result), privateData);
    return JSON.parse(result.content[0].text);
  }
  const baseline = await answer(mine);
  assert.equal(baseline.shopify_catalog_results.length, 1);
  const old = titles(baseline);
  assert.ok(old.indexOf('Repair Shampoo') >= 2);
  process.env[trial] = '1';
  const ranked = await answer(mine);
  const expected = ['Repair Shampoo', ...old.filter(t => t !== 'Repair Shampoo')];
  assert.deepEqual(titles(ranked), expected);
  assert.deepEqual(ranked.shopify_catalog_results, baseline.shopify_catalog_results);
  assert.deepEqual(ranked.products.slice().sort((a, b) => a.id.localeCompare(b.id)),
    baseline.products.slice().sort((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(ranked.safety, baseline.safety);
  const shared = { page_size: pageSize };
  const before = reads;
  for (const account of [other, mine, direct]) {
    assert.deepEqual(titles(await answer(account, shared)), old);
  }
  assert.equal(reads, before, 'a cache hit never carries a previous proof, even for the tester');

  const [eligible, unlisted, api] = await Promise.all([
    answer(mine), answer(other), answer({ ...direct, 'x-pivota-recall-search': 'spoof' }),
  ]);
  assert.deepEqual(titles(eligible), expected);
  assert.deepEqual(titles(unlisted), old);
  assert.deepEqual(titles(api), old);
  assert.equal(unlisted.shopify_catalog_results, undefined);
  assert.equal(api.shopify_catalog_results, undefined);

  const moved = [];
  for (const [label, fresh, headers] of [
    ['replacement', second, other], ['renewal', grant(now + 4200), mine],
  ]) {
    process.env.MCP_CATALOG_TESTERS_JSON = fresh;
    const changed = titles(await answer(headers));
    if (JSON.stringify(changed) !== JSON.stringify(old)) moved.push(label);
    process.env.MCP_CATALOG_TESTERS_JSON = grant();
  }
  // A winner beyond this page must not affect either page.
  assert.deepEqual(titles(await answer(mine, { page_size: 2 })), old.slice(0, 2));
  assert.deepEqual(titles(await answer(mine, { page_size: 2, page: 2 })), old.slice(2, 4));
  for (overrides of [{ inventory_quantity: 0 }, { offer_payload: { transaction_ready: false } },
    { offer_payload: { inventory: { quantityAvailable: 0 } } }]) {
    assert.deepEqual(titles(await answer(mine)), old);
  }
  overrides = {};

  for (const [name, setting] of [
    [trial, '*'], [flag, 'agent_1123456789abcdef'], ['SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK', '0'],
    ['SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION', '1'], ['SHOPIFY_GLOBAL_CATALOG_LANE', 'shadow'],
    ['MCP_CATALOG_TESTERS_JSON', JSON.stringify([...JSON.parse(grant()), ...JSON.parse(second)])],
    ['MCP_CATALOG_TESTERS_JSON', second], ['MCP_CATALOG_TESTERS_JSON', grant(now - 60)],
    ['SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ', '1'], ['SHOPIFY_HOSTED_TRIAL_SCOPE_JSON', '[]'],
  ]) {
    const saved = process.env[name];
    withdraw = () => { process.env[name] = setting; };
    assert.deepEqual(titles(await answer(mine)), old, name + ' changed during the search');
    withdraw = null;
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
  withdraw = () => {
    process.env.MCP_CATALOG_TESTERS_JSON = grant(now + 4200);
    process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON = scopeFor(grant(now + 4200));
  };
  assert.deepEqual(titles(await answer(mine)), old);
  withdraw = null;
  process.env.MCP_CATALOG_TESTERS_JSON = grant();
  process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON = scopeFor(grant());
  assert.deepEqual(titles(await answer(mine)), expected);
  assert.doesNotMatch(JSON.stringify(calls), privateData);
  assert.ok(calls.every(c => c.query === 'repair shampoo' && c.market === 'US' && c.currency === 'USD'));
  assert.deepEqual(moved, [], 'The original title ordering approval must not transfer to a later grant');
});
