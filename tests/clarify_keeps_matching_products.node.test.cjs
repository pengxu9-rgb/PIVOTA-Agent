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
const { namesRequestedProduct } = require('../src/services/requestedProduct');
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

test('a color, a size or a place in the request is not the product', async () => {
  const other = ['Phone Case Black', 'Black Dress', 'Office Chair Mat', 'Coffee Table Book', 'Travel Pillow Large',
    'Kitchen Knife', 'Doll House Toy Set', 'Down Jacket'];
  for (const [query, wanted] of [['yoga mat black', 'Premium Yoga Mat 6mm'], ['desk lamp in black', 'LED Desk Lamp'],
    ['picture frame in black', 'Wood Picture Frame 8x10'], ['lamp for office', 'LED Desk Lamp'],
    ['storage box large', 'Storage Box Set'], ['timer for kitchen', 'Digital Timer'],
    ['headphones wireless', 'Bluetooth Headphones'], ['table', 'Oak Dining Table'], ['phone', 'Android Phone 128GB']]) {
    const { out } = await decide(query, [...other, wanted].map((t, i) => row(t, i)));
    assertAsked(out, [wanted]);
  }
  for (const query of ['something black', 'black', 'something for the office', 'recommend something good']) {
    const { out } = await decide(query, [...other, 'Good Genes Serum'].map((t, i) => row(t, i)));
    assertAsked(out, []);
  }
});

test('a listing is kept only when it is that kind of product', () => {
  for (const [query, title, brand] of [['sofa', 'Leather Couch, 3 Seater'], ['plates', 'Set of 4 Dinner Plates'],
    ['water bottles', 'Insulated Water Bottle 24 oz'], ['nike shoes', 'Air Zoom Shoes', 'Nike'],
    ['wireless headphones', 'Bluetooth Headphones'], ['瑜伽垫 黑色', '加厚 瑜伽垫'], ['ring light', 'LED Ring Light, 10 inch'],
    ['battery pack', 'USB Battery Pack'], ['toaster', '2-Slice Toaster Stainless Steel'], ['tv stand', 'TV Stand for 65 Inch TVs'],
    ['plug in night light', 'Plug In Night Light'], ['desk', 'Standing Desk, Adjustable Height'],
    ['vase', 'Glass Vase in Blue'], ['knife set', 'Chef Knife Set'], ['orange juice', 'Orange Juice 1L'],
    ['i need a tent please', '2-Person Tent']]) {
    assert.equal(namesRequestedProduct(query, { title, brand }), true, `${query} => ${title}`);
  }
  for (const [query, title] of [['coffee table', 'Coffee Table Book'], ['yoga mat', 'Yoga Mat Bag'],
    ['yoga mat', 'Office Chair Mat'], ['yoga mat indigo', 'Phone Case Indigo'], ['apple watch', 'Apple Watch Band'],
    ['picture frame', 'Bike Frame'], ['nike shoes', 'Running Shoes'], ['瑜伽垫 黑色', '雨伞 黑色'], ['手机 黑色', '手机壳 黑色'],
    ['ring light', 'Wedding Ring'], ['battery pack', 'AA Battery'], ['leather sofa', 'Fabric Couch'], ['sofa', 'Sofa Cover'], ['desk lamp', 'Bulb for Desk Lamp'], ['laptop', 'Laptop Stand Aluminum'],
    ['knife set', 'Doll House Toy Set'], ['knife set', 'Bread Knife'], ['rug 5x7', '5x7 Picture Frame'],
    ['gift for him', 'Birthday Gift'], ['cell phone', 'Cell Phone Stand Black'], ['new products', 'New Balance Shoes'], ['', 'Desk Lamp']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const listing of [null, {}, { title: 7 }]) assert.equal(namesRequestedProduct('desk lamp', listing), false);
});

test('gift, mission and scenario requests are unchanged', async () => {
  for (const query of ['best gift', 'gift ideas', 'what should i buy', 'water bottle for travel']) {
    const { intent, out } = await decide(query, [row('Gift Card'), row('Steel Water Bottle', 1)]);
    assert.ok(['gift', 'mission', 'scenario'].includes(intent.query_class));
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
  const products = ['Garden Trowel, Wood Handle', 'Garden Trowel Set', 'Doll House Toy Set', 'Down Jacket', 'Lipstick Set']
    .map((t, i) => row(t, i, { source: 'external_seed', product_url: `https://shop.example/products/t${i}` }));
  nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { status: 'success', success: true, products, total: 5, has_more: false });
  const { body } = await requestTo(server).post('/mcp').send({ jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: { query: 'garden trowel', market: 'US', page_size: 5 } } }).expect(200);
  const page = body.result.structuredContent || JSON.parse(body.result.content[0].text);
  assertAsked(page, ['Garden Trowel, Wood Handle', 'Garden Trowel Set']);
  assert.equal(page.total, 2);
});
