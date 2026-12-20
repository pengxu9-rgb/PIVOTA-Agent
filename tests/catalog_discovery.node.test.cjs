'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { exactProductRank, generalCatalogSearch, seedTimedOut, rankCatalogPage, seedLookupPage } = require('../src/services/catalogDiscovery');
const { buildFindProductsMultiContext, applyFindProductsMultiPolicy } = require('../src/findProductsMulti/policy');

const ROUTING = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
const LOOKUP = 'AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED';
function setFlag(t, key, value) {
  const original = process.env[key];
  const set = v => { if (v == null) delete process.env[key]; else process.env[key] = v; };
  t.after(() => set(original));
  set(value);
}

test('only operation-level timeout signals count, across old and new gateway projections', () => {
  assert.equal(seedTimedOut({ external_seed_query_timeout: false, route_health: { external_seed_cache_status: 'query_timeout' } }), true);
  assert.equal(seedTimedOut({ external_seed_query_timeout: true }, { external_seed_query_timeout: false }), true);
  assert.equal(seedTimedOut({ message: 'query_timeout', external_seed_skip_reason: 'cache_hit' }), false);
});

test('the two settings are independent, default off, and only 1 enables either', async t => {
  const { byRelevance } = await import('../mcp-server/src/recallLive.js');
  const card = { title: 'Water Bottle', canonical_url: 'https://store.example/product/bottle',
    merchant_domain: 'store.example', source: 'external_seed', platform: 'external', source_position: 1 };
  const query = 'water bottle';
  const order = [{ title: 'Jug', source_position: 0 }, card];
  setFlag(t, ROUTING);
  setFlag(t, LOOKUP);
  function check(route, lookup) {
    assert.equal(generalCatalogSearch({ query, generalCatalogHop: true, [ROUTING]: '1' }, false), route);
    assert.equal(generalCatalogSearch({ query: 'Liquid Blush Serum' }, true), route);
    const first = route ? card : order[0];
    assert.equal(rankCatalogPage(query, order)[0], first);
    assert.equal(byRelevance(order.map(item => ({ item })), query)[0].item, first);
    assert.equal(seedLookupPage(card), lookup ? card.canonical_url : null);
    assert.equal(seedLookupPage({ ...card, merchant_domain: 'other.example' }), null);
    assert.equal(seedLookupPage({ ...card, canonical_url: card.canonical_url + '?tracking=1' }), null);
    for (const url of ['https://localhost/product/bottle', 'https://127.0.0.1/product/bottle',
      'https://store.example/account/product/bottle', 'https://store.example/%61dmin/product/bottle']) {
      assert.equal(seedLookupPage({ ...card, canonical_url: url, merchant_domain: new URL(url).host }), null);
    }
  }
  check(false, false);
  for (const value of ['0', 'on', 'true', ' 1', '']) {
    process.env[ROUTING] = process.env[LOOKUP] = value;
    check(false, false);
  }
  process.env[ROUTING] = '1';
  check(true, false);
  process.env[LOOKUP] = '1';
  check(true, true);
  delete process.env[ROUTING];
  check(false, true);
});

test('search cache keys isolate both rollouts for native and UCP calls while other operations stay stable', async t => {
  const { commerceToolParamsKey } = await import('../mcp-server/src/commerceToolSurface.js');
  const args = { query: 'bottle', market: 'US' };
  const ucp = { meta: {}, catalog: { query: 'bottle', context: { address_country: 'US' } } };
  setFlag(t, ROUTING);
  setFlag(t, LOOKUP);
  const search = () => commerceToolParamsKey('search_catalog', args);
  const detail = () => commerceToolParamsKey('get_product', { product_id: 'p1' });
  const original = search();
  const productKey = detail();
  assert.match(original, /^search_catalog:\{/);
  const keys = new Set();
  for (const route of ['0', '1']) {
    process.env[ROUTING] = route;
    for (const lookup of ['0', '1']) {
      process.env[LOOKUP] = lookup;
      if (route === '0' && lookup === '0') assert.equal(search(), original);
      keys.add(search());
      assert.equal(search(), commerceToolParamsKey('search_catalog', ucp, { dialect: 'ucp' }));
      assert.equal(detail(), productKey);
    }
  }
  assert.equal(keys.size, 4);
});

test('partial pages remain visible and uncached across authenticated and public tool surfaces', async t => {
  const { createCommerceToolSurface } = await import('../mcp-server/src/commerceToolSurface.js');
  const { createPublicReadToolSurface } = await import('../mcp-server/src/publicReadToolSurface.js');
  setFlag(t, 'COMMERCE_READ_CACHE_ENABLED', '1');
  setFlag(t, 'PUBLIC_READ_CACHE_ENABLED', '1');
  for (const surface of [createCommerceToolSurface, createPublicReadToolSurface]) {
    let calls = 0;
    const door = surface({ execute: async () => ({
      status: 'success', success: true,
      products: [{ title: 'Bottle', pivota_signature_id: 'sig_bottle', price: 12, currency: 'USD', in_stock: true }],
      metadata: ++calls === 1 ? { external_seed_query_timeout: false, route_health: { external_seed_skip_reason: 'query_timeout' } } : {},
    }) });
    for (const expected of [1, 2, 2]) {
      const page = await door.callTool('search_catalog', { query: 'bottle', market: 'US' }, {});
      assert.equal(page.products[0]?.title, 'Bottle');
      assert.equal(calls, expected);
    }
  }
});

test('defaults preserve budget caps and clarifications, opt-in is restricted to kernel requests', async t => {
  const { queryOnlySourcesAllowed } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  setFlag(t, ROUTING);
  setFlag(t, 'SEARCH_BUDGET_REQUIRE_MARKER');
  const context = (query, kernel = true) => buildFindProductsMultiContext({
    payload: { search: { query } }, metadata: {}, generalCatalogHop: true, kernelCatalogHop: kernel,
  });
  for (const enabled of [false, true]) {
    if (enabled) process.env[ROUTING] = '1';
    for (const kernel of [true, false]) {
      const { adjustedPayload, intent } = await context('water bottle 20', kernel);
      const optedIn = enabled && kernel;
      assert.equal(adjustedPayload.search.price_max, optedIn ? undefined : 20);
      assert.equal(intent.hard_constraints.price.max, optedIn ? null : 20);
      assert.equal(adjustedPayload.search.catalog_surface, optedIn ? 'all' : undefined);
    }
    const query = 'water bottle';
    const { adjustedPayload, intent } = await context(query);
    const out = applyFindProductsMultiPolicy({ intent, rawUserQuery: query, requestPayload: adjustedPayload,
      generalCatalogHop: true, metadata: {}, response: { products: [{ title: query, price: 12, currency: 'USD' }] } });
    assert.equal(out.metadata.search_decision.final_decision, enabled ? 'products_returned' : 'clarify');
    assert.equal(out.products.length, enabled ? 1 : 0);
    for (const dialect of ['mcp', 'ucp']) {
      const allowed = q => queryOnlySourcesAllowed(dialect === 'ucp' ? { catalog: { query: q } } : { query: q }, dialect);
      assert.equal(allowed('water bottle 20'), enabled);
      assert.equal(allowed('water bottle under $20'), false);
    }
  }
});

test('named beauty products, general merchandise and existing dedicated lanes stay distinct', t => {
  setFlag(t, ROUTING, '1');
  assert.equal(generalCatalogSearch({ query: 'water bottle' }, false), true);
  assert.equal(generalCatalogSearch({ query: 'Liquid blush serum • #01 Fig' }, true), true);
  for (const query of ['best liquid serum', 'serum for dry skin', 'sensitive skin treatment', 'lip balm']) {
    assert.equal(generalCatalogSearch({ query }, true), false);
  }
  for (const attrs of [{ merchant_id: 'm' }, { price_min: 0 }, { category: 'toys' }, { in_stock_only: true },
    { catalog_surface: 'beauty' }, { semantic_contract: {} }]) {
    assert.equal(generalCatalogSearch({ query: 'model car', ...attrs }, false), false);
  }
});

test('whole title and brand rank before loose or partial hits without creating evidence', t => {
  setFlag(t, ROUTING, '1');
  const other = { title: 'Liquid Blush Serum', brand: 'Dollhouse' };
  const matching = { title: other.title, brand: 'Doll' };
  const order = [other, matching];
  assert.deepEqual(rankCatalogPage('doll liquid blush serum', order), [matching, other]);
  assert.equal(order[0], other);
  assert.equal(exactProductRank('Doll liquid blush serum', other), 0);
  assert.equal(exactProductRank('Model 1/32', { title: 'Model 1/320' }), 0);
  assert.equal(exactProductRank('Stanley socket 1/2 inch', { title: 'Stanley socket 1.2 inch' }), 0);
  const row = { title: other.title, variants: [{ title: '#01 Pear' }, { title: '#02 Fig' }] };
  assert.equal(exactProductRank('Liquid Blush Serum • #01 Fig', row), 0);
  assert.equal(exactProductRank('Liquid Blush Serum • #02 Fig', row), 3);
  assert.equal(row.variant_id, undefined);
});

test('models and shades never invent dollar limits, even in scoped lookups, while explicit budgets still filter', async t => {
  setFlag(t, ROUTING, '1');
  for (const [query, fields, max, price] of [
    ['McLaren Senna Jada 1/32', { category: 'toys' }, null, 28],
    ['K18 hair mask', { price_max: 40 }, 40, 50],
    ['Water bottle #01 under $20', {}, 20, 30],
    ['Liquid Blush Serum • #01 Fig', { price_min: 5 }, null, 2],
  ]) {
    const ctx = await buildFindProductsMultiContext({ payload: { search: { query, ...fields } },
      metadata: {}, kernelCatalogHop: true, generalCatalogHop: !Object.keys(fields).length });
    assert.equal(ctx.intent.hard_constraints.price.max, max, query);
    assert.equal(ctx.adjustedPayload.search.price_max ?? null, max, query);
    if (max != null || fields.price_min != null) {
      const out = applyFindProductsMultiPolicy({ response: { products: [{ title: query, price, currency: 'USD' }] },
        intent: ctx.intent, requestPayload: ctx.adjustedPayload, rawUserQuery: query, metadata: {}, generalCatalogHop: true });
      assert.deepEqual(out.products, [], query);
    }
  }
});
