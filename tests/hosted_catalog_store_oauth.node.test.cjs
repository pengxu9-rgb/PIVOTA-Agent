'use strict';

// Signed /mcp on loopback. Only the primary, catalog and store responses are fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('Only the enrolled OAuth tester sees fresh store evidence for each shown option, without a purchase decision', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe, SERVE_SOURCE } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { observeProduct } = await import('../mcp-server/src/catalogOptionProof.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const digest = createHash('sha256').update(JSON.stringify(['search-v1', agent, iss, client, tester])).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const grant = end => JSON.stringify([[digest, now - 120, end, true]]);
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
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', MCP_CATALOG_TESTERS_JSON: grant(now + 3600),
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent,
    SEARCH_BUDGET_REQUIRE_MARKER: '1',
  };
  nock.disableNetConnect();
  const input = { query: 'black cotton crew socks', market: 'US', page: 1, page_size: 5 };
  const url = 'https://store.example/products/socks';
  const variants = ['Small', 'Large'].map((title, i) => {
    const id = 'gid://shopify/ProductVariant/' + (123456 + i);
    const tracking = 'shcgid=catalog&shclid=click' + i;
    return {
      id, source_id: id + '?' + tracking, url: url + '?variant=' + (123456 + i) + '&' + tracking,
      seller: { domain: 'store.example' }, title, selected_options: [{ name: 'Size', value: title }],
      price: { amount: 950, currency: 'USD' }, availability: { available: true },
    };
  });
  const product = { id: 'gid://shopify/Product/12345', title: 'Black cotton crew socks', variants,
    options: [{ name: 'Size', values: ['Small', 'Large'] }], variant_count: variants.length };
  const raw = { ...product, variants: variants.map(v => ({ ...v, id: v.source_id })) };
  assert.equal(observeProduct(product, raw, { source: SERVE_SOURCE, market: 'US', currency: 'USD' }), 'complete');

  const searches = [], reads = [];
  let replay = false, revokeDuringRead = false;
  const reader = {
    topK: 3, liveBudgetMs: 600,
    async read(cards, market, ms) {
      const checked = new Date(Date.now() - (replay ? 60000 : 0)).toISOString();
      reads.push({ cards: structuredClone(cards), market, ms, checked });
      if (revokeDuringRead) process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 60);
      // Both prices differ from the catalog and one size is sold out. The store may reorder answers.
      return cards.map(card => ({
        ...card, price: card.source_variant_id === '123456' ? 10.25 : 12.75,
        price_source: 'merchant_live', price_as_of: checked, currency: 'USD',
        live_read: { status: 'verified', checked_at: checked, market, currency: 'USD', host: 'store.example',
          handle: 'socks', variant_id: card.source_variant_id, variant_in_stock: card.source_variant_id === '123457' },
      })).reverse();
    },
  };
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    async search(args) { searches.push(args); return [product]; },
    getHostedReader: () => reader,
  });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async sub => {
    const token = await new SignJWT({ iss, aud, sub, scope: 'pivota.checkout pivota.account',
      client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };
  const mine = await auth(tester), other = await auth('other_account');
  const privateData = /fixture_tester|other_account|purchase-fixture|issuer\.example|Bearer |ak_live_|agent_0123456789abcdef|mcpc_catalog_host|HOSTED_STORE_READ/i;
  async function search(headers, { served = true, read = false, withdraw } = {}) {
    const before = searches.length, readBefore = reads.length;
    const upstream = nock(invoke).post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
      .reply(200, (_uri, body) => {
        assert.equal(body.operation, 'find_products_multi');
        assert.deepEqual(body.payload.search, input);
        withdraw?.();
        return { success: true, status: 'success', products: [], total: 0 };
      });
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: input } })
      .expect(200);
    upstream.done();
    const result = response.body.result;
    assert.notEqual(result.isError, true);
    assert.doesNotMatch(JSON.stringify([result, searches, reads]), privateData);
    const answer = JSON.parse(result.content[0].text);
    assert.deepEqual(answer.products, []);
    assert.equal(searches.length - before, served || withdraw || read ? 1 : 0, 'catalog search count');
    assert.equal(reads.length - readBefore, read ? 1 : 0, 'store batch count');
    if (!served) {
      assert.equal(answer.shopify_catalog_results, undefined);
      assert.equal(answer.shopify_catalog_note, undefined);
      return;
    }
    assert.equal(answer.shopify_catalog_results.length, 1);
    assert.match(answer.shopify_catalog_note, /not a quote/i);
    assert.match(answer.shopify_catalog_note, /prepare_purchase/);
    const [item] = answer.shopify_catalog_results;
    assert.equal(item.price_is_informational, true);
    assert.equal(item.matched_shopify_variant_id, undefined);
    assert.deepEqual(item.catalog_variants.map(v => [v.shopify_variant_id, v.product_url]),
      variants.map(v => [v.source_id, v.url]));
    // Only this observation timestamp changes on every catalog response.
    const { observed_at, ...listing } = item;
    return listing;
  }

  const baseline = await search(mine);
  process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ = '1';
  const fresh = await search(mine, { read: true });
  const [{ cards, market, ms, checked }] = reads;
  assert.equal(market, 'US');
  assert.ok(ms > 0 && ms <= reader.liveBudgetMs);
  // No query, URL parameters, attribution, account identity or credentials leave with the store request.
  assert.deepEqual(cards, ['123456', '123457'].map(source_variant_id => ({
    destination_url: url, source_variant_id, currency: 'USD',
  })));
  assert.deepEqual(fresh, { ...baseline, catalog_variants: baseline.catalog_variants.map((v, i) => ({
    ...v, store_check: { amount_minor: i ? 1275 : 1025, currency: 'USD', in_stock: i === 1, checked_at: checked },
  })) });
  replay = true;
  assert.deepEqual(await search(mine, { read: true }), baseline, 'prior-request checks must not survive');
  replay = false;
  await search(other, { served: false });
  delete process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID;
  assert.deepEqual(await search(mine), baseline);
  process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID = agent;
  // The same signed token cannot authorize a store read after its grant is withdrawn during primary search.
  await search(mine, { served: false, withdraw: () => { process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 60); } });
  await search(mine, { served: false });
  // A withdrawal after the store request starts must also stop evidence and the listing from escaping.
  process.env.MCP_CATALOG_TESTERS_JSON = grant(now + 3600);
  revokeDuringRead = true;
  await search(mine, { read: true, served: false });
});
