'use strict';

// Signed /mcp requests with a local issuer and separate primary and Shopify fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('Accuracy guidance is private to the hosted tester and leaves both catalog requests and purchase options intact', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID';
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
  const variants = ['Small', 'Large'].map((title, index) => ({
    id: 'gid://shopify/ProductVariant/' + (42 + index),
    source_id: 'gid://shopify/ProductVariant/' + (42 + index) + '?shcgid=catalog&shclid=click' + index,
    url: 'https://store.example/products/socks?variant=' + (42 + index) + '&shcgid=catalog&shclid=click' + index,
    seller: { domain: 'store.example' }, title, price: { amount: 950, currency: 'USD' },
    availability: { available: true },
  }));
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    async search(args) {
      calls.push(args);
      return [{ id: 'gid://shopify/p/socks', title: 'Black cotton crew socks', variants }];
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
  const queries = ['black cotton crew socks', '黑色棉质中筒袜', '黒の綿素材のクルーソックス',
    '검은색 면 크루 양말', 'stoking kapas hitam paras pertengahan betis'];
  const privateData = /fixture_tester|other_account|purchase-fixture|issuer\.example|Bearer |ak_live_|agent_0123456789abcdef|mcpc_catalog_host|HOSTED_ACCURACY_AGENT_ID/i;
  const post = (headers, body) => requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
    .send({ jsonrpc: '2.0', id: 1, ...body }).expect(200);

  async function listing(headers) {
    const before = calls.length;
    const response = await post(headers, { method: 'tools/list' });
    assert.equal(calls.length, before, 'listing must never call the supplier');
    const tool = response.body.result.tools.find(item => item.name === 'search_catalog');
    assert.ok(tool.description.length <= 1024);
    assert.doesNotMatch(JSON.stringify(tool), privateData);
    return tool;
  }

  async function search(headers, { query = queries[0], served = true, withdraw } = {}) {
    const input = { query, market: 'US', page: 1, page_size: 5 };
    const before = calls.length;
    let primary;
    const upstream = nock(invoke).post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
      .reply(200, (_uri, body) => {
        primary = body;
        withdraw?.();
        return { success: true, status: 'success', products: [], total: 0 };
      });
    const response = await post(headers, { method: 'tools/call', params: { name: 'search_catalog', arguments: input } });
    upstream.done();
    assert.equal(primary.operation, 'find_products_multi');
    assert.deepEqual(primary.payload.search, input);
    const result = response.body.result;
    assert.notEqual(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), privateData);
    const answer = JSON.parse(result.content[0].text);
    assert.deepEqual(answer.products, []);
    assert.equal(calls.length - before, served || withdraw ? 1 : 0, query);
    if (calls.length > before) {
      const sent = calls[before];
      assert.deepEqual([sent.query, sent.market, sent.currency], [query, 'US', 'USD']);
      assert.doesNotMatch(JSON.stringify(sent), privateData);
    }
    if (!served) {
      assert.equal(answer.shopify_catalog_results, undefined);
      assert.equal(answer.shopify_catalog_note, undefined);
      return;
    }
    assert.equal(answer.shopify_catalog_results.length, 1);
    const item = answer.shopify_catalog_results[0];
    assert.equal(item.price_is_informational, true);
    assert.deepEqual(item.catalog_variants.map(v => [v.title, v.shopify_variant_id, v.product_url, v.shcgid, v.shclid]),
      variants.map((v, i) => [v.title, v.source_id, v.url, 'catalog', 'click' + i]));
    const note = answer.shopify_catalog_note;
    assert.match(note, /not a quote/i);
    assert.match(note, /prepare_purchase/);
    assert.ok(!note.includes(query), 'guidance must not repeat the input');
    return note;
  }

  const baseline = await listing(mine);
  const unlisted = await listing(other);
  const directListing = await listing(direct);
  const originalNote = await search(mine);
  assert.doesNotMatch(baseline.description, /English/);
  assert.doesNotMatch(originalNote, /exact match/i);
  for (const invalid of ['*', 'agent_1123456789abcdef', agent + ',agent_1123456789abcdef']) {
    process.env[flag] = invalid;
    assert.deepEqual(await listing(mine), baseline);
    assert.equal(await search(mine), originalNote);
  }

  process.env[flag] = agent;
  process.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'shadow';
  assert.deepEqual(await listing(mine), baseline);
  delete process.env.SHOPIFY_GLOBAL_CATALOG_LANE;
  const guided = await listing(mine);
  assert.match(guided.description, /English/);
  assert.deepEqual(guided, { ...baseline, description: guided.description });
  for (const query of queries) {
    assert.match(await search(mine, { query }), /exact match/i, query);
  }
  assert.deepEqual(await listing(other), unlisted);
  await search(other, { served: false });
  await search(await auth(tester, 'pivota.account'), { served: false });
  assert.deepEqual(await listing(direct), directListing);
  await search(direct, { served: false });
  // A direct caller independently allowed to search Shopify still gets the original guidance.
  process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = agent;
  assert.deepEqual(await listing(direct), directListing);
  assert.equal(await search(direct), originalNote);
  delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;

  // The supplier has already replied by the time the primary fixture withdraws access.
  await search(mine, { served: false, withdraw: () => { process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 60); } });
  assert.deepEqual(await listing(mine), unlisted);
  await search(mine, { served: false });
  process.env.MCP_CATALOG_TESTERS_JSON = grant();
  // Turning off guidance alone preserves both options and the original purchase instructions.
  assert.equal(await search(mine, { withdraw: () => { delete process.env[flag]; } }), originalNote);
  assert.deepEqual(await listing(mine), baseline);
  assert.equal(await search(mine), originalNote);

  // The same successful primary page must remain available to everyone
  // except the one active tester, even for the same registered OAuth client.
  process.env[flag] = agent;
  const modelSwitch = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD';
  const primary = { success: true, status: 'success', total: 1, products: [
    { source: 'external_seed', platform: 'external', title: 'Palette', price: 10, currency: 'USD' }],
    reply: 'Old lead', has_good_match: true, match_confidence: 1, match_tier: 'medium',
    metadata: { search_decision: { clarify_triggered: false, final_decision: 'products_returned' } } };
  const query = 'Canon EOS R50 微单相机单机身';
  async function modelAnswer(headers) {
    const upstream = nock(invoke).post('/agent/shop/v1/invoke').reply(200, primary);
    const response = await post(headers, { method: 'tools/call', params: { name: 'search_catalog',
      arguments: { query, market: 'US', page: 1, page_size: 5 } } });
    upstream.done();
    assert.doesNotMatch(JSON.stringify(response.body.result), privateData);
    return JSON.parse(response.body.result.content[0].text);
  }
  assert.equal((await modelAnswer(mine)).products.length, 1);
  process.env[modelSwitch] = '1';
  const guarded = await modelAnswer(mine);
  assert.deepEqual(guarded.products, []);
  assert.equal(guarded.has_good_match, false);
  assert.equal(guarded.reply, undefined);
  assert.equal(guarded.shopify_catalog_results[0].catalog_variants[0].product_url, variants[0].url);
  assert.equal((await modelAnswer(other)).products.length, 1);
  assert.equal((await modelAnswer(direct)).products.length, 1);
  delete process.env[modelSwitch];
  assert.equal((await modelAnswer(mine)).products.length, 1);
});
