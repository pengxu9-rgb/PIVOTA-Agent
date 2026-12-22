'use strict';

// A broad non-beauty request is both searched and questioned. A short page, or one with mixed
// categories, must not cost the buyer the products that name what they asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://clarify-keeps.example';
const { server, port } = holdLoopbackPort();

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '0',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
for (const name of ['MCP_GENERAL_CATALOG_SEARCH_ENABLED', 'FPM_CLARIFY_NEVER_EMPTY', 'PUBLIC_READ_MCP_ENABLED',
  'DATABASE_URL']) delete process.env[name];
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);

const policyPath = require.resolve('../src/findProductsMulti/policy');
const { applyFindProductsMultiPolicy, buildFindProductsMultiContext } = require(policyPath);
server.on('request', require('../src/server'));
test.afterEach(() => nock.cleanAll());
test.after(() => {
  nock.enableNetConnect();
  server.close();
  server.closeAllConnections();
});

const row = (title, i = 0, extra = {}) => ({ product_id: 'p' + i, merchant_id: 'm1', title, price: 20, currency: 'USD',
  in_stock: true, ...extra });
const titles = out => out.products.map(p => p.title);

async function decide(query, products, apply = applyFindProductsMultiPolicy) {
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US', limit: products.length } }, metadata: {} });
  return { intent, out: apply({ intent, rawUserQuery: query, requestPayload: adjustedPayload, metadata: {},
    response: { status: 'success', success: true, products } }) };
}

function assertAsked(out, products) {
  assert.deepEqual(titles(out), products);
  assert.ok(out.clarification?.question);
  assert.equal(out.metadata.search_decision.final_decision,
    products.length ? 'products_returned_with_clarification' : 'clarify');
}

test('a page of fewer than six keeps the matching products and asks', async () => {
  for (const [query, title] of [['stainless steel water bottle', 'Stainless Steel Water Bottle 24 oz'],
    ['garden trowel', 'Garden Trowel, Wood Handle']]) {
    for (const n of [1, 5]) {
      const page = Array.from({ length: n }, (_, i) => row(`${title} ${i}`, i));
      const { intent, out } = await decide(query, page);
      assert.equal(intent.query_class, 'exploratory');
      assert.equal(intent.ambiguity.needs_clarification, true);
      assertAsked(out, page.map(p => p.title));
    }
  }
});

test('a page of mixed categories keeps only the matching products, at any size', async () => {
  const noise = ['Doll House Toy Set', 'Down Jacket', 'Vitamin C Serum 30ml', 'Lipstick Set', 'Dog Leash',
    'Hiking Backpack', 'Toddler Potty Trainer', 'Necklace'];
  for (const n of [4, noise.length]) {
    const { out } = await decide('yoga mat', [...noise.slice(0, n), 'Premium Yoga Mat 6mm'].map((t, i) => row(t, i)));
    assertAsked(out, ['Premium Yoga Mat 6mm']);
  }
});

test('no matching product, or no product named, still gets the question alone', async () => {
  const page = ['Doll House Toy Set', 'Down Jacket', 'Vitamin C Serum 30ml', 'Garden Hose 50 ft'].map((t, i) => row(t, i));
  for (const query of ['desk lamp', 'surprise me', 'any recommendations', 'show me best sellers', '推荐点东西']) {
    const { out } = await decide(query, page);
    assertAsked(out, []);
  }
});

test('gift and mission requests are unchanged', async () => {
  for (const query of ['best gift', 'gift ideas', 'what should i buy']) {
    const { intent, out } = await decide(query, [row('Gift Card'), row('Gift Box Candle', 1)]);
    assert.ok(['gift', 'mission'].includes(intent.query_class));
    assert.deepEqual(out.products, []);
  }
});

test('FPM_CLARIFY_NEVER_EMPTY=false restores the empty page', async t => {
  const cached = require.cache[policyPath];
  t.after(() => { delete process.env.FPM_CLARIFY_NEVER_EMPTY; require.cache[policyPath] = cached; });
  process.env.FPM_CLARIFY_NEVER_EMPTY = 'false';
  delete require.cache[policyPath];
  const { out } = await decide('yoga mat', [row('Premium Yoga Mat 6mm')], require(policyPath).applyFindProductsMultiPolicy);
  assertAsked(out, []);
});

test('the /mcp search returns the matching products with a page of five', async () => {
  const products = ['Garden Trowel, Wood Handle', 'Hand Trowel', 'Doll House Toy Set', 'Down Jacket', 'Lipstick Set']
    .map((t, i) => row(t, i, { source: 'external_seed', product_url: `https://shop.example/products/t${i}` }));
  nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { status: 'success', success: true, products, total: 5, has_more: false });
  const { body } = await requestTo(server).post('/mcp').send({ jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: { query: 'garden trowel', market: 'US', page_size: 5 } } }).expect(200);
  const page = body.result.structuredContent || JSON.parse(body.result.content[0].text);
  assertAsked(page, ['Garden Trowel, Wood Handle', 'Hand Trowel']);
  assert.equal(page.total, 2);
});
