'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { exactProductRank, generalCatalogSearch, seedTimedOut, rankCatalogPage } = require('../src/services/catalogDiscovery');
const { buildFindProductsMultiContext, applyFindProductsMultiPolicy } = require('../src/findProductsMulti/policy');

test('only operation-level timeout signals count, across old and new gateway projections', () => {
  assert.equal(seedTimedOut({ external_seed_query_timeout: false, route_health: { external_seed_cache_status: 'query_timeout' } }), true);
  assert.equal(seedTimedOut({ external_seed_query_timeout: true }, { external_seed_query_timeout: false }), true);
  assert.equal(seedTimedOut({ message: 'query_timeout', external_seed_skip_reason: 'cache_hit' }), false);
});

test('named beauty products, general merchandise and existing dedicated lanes stay distinct', () => {
  assert.equal(generalCatalogSearch({ query: 'water bottle' }, false), true);
  assert.equal(generalCatalogSearch({ query: 'Liquid blush serum • #01 Fig' }, true), true);
  for (const query of ['best liquid serum', 'serum for dry skin', 'sensitive skin treatment', 'lip balm']) {
    assert.equal(generalCatalogSearch({ query }, true), false);
  }
  for (const attrs of [{ merchant_id: 'm' }, { price_min: 0 }, { category: 'toys' },
    { catalog_surface: 'beauty' }, { semantic_contract: {} }]) {
    assert.equal(generalCatalogSearch({ query: 'model car', ...attrs }, false), false);
  }
});

test('whole title and brand rank before loose or partial hits without creating evidence', () => {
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

test('models and shades never invent dollar limits, even in scoped lookups, while explicit budgets still filter', async () => {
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
