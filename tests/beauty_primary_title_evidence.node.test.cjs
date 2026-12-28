'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Real canonical mapper, serving checks and both page cuts. No DB or provider.
Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', SERVE_LIVE_MERCHANT_PRICE: 'false',
  PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', PIVOT_BEAUTY_LEGACY_TOOL_SCOPE_RECALL_ENABLED: 'false',
  PIVOT_BEAUTY_PARALLEL_SCOPE_RECALL_ENABLED: 'true', SEARCH_NAMED_KIND: '0',
  SEARCH_BEAUTY_FEWER_LIMITS: '1', FPM_ENFORCE_REQUESTED_PAGE_SIZE: 'true',
});
delete process.env.DATABASE_URL;
const flag = 'SEARCH_PRIMARY_TITLE_EVIDENCE';
delete process.env[flag];
let timeout = false;
let overrides = {};
const query = async () => {
  if (timeout) {
    timeout = false;
    throw Object.assign(new Error('local partial read fixture'), { code: '57014' });
  }
  return { rows: [] };
};
Object.assign(require('../src/db'), { query, queryWithBudget: query, withClient: undefined });
const labels = [
  'Moisture Repair Shampoo', 'Repairs and Strengthening Shampoo', 'Repair Shampoo',
  'Delicate Repair Shampoo', 'Balance Shampoo', 'Shampoo Repair', 'Deep Repair Shampoo',
];
require('../src/services/canonicalCatalogSearch').fetchCanonicalChainRows = async () =>
  labels.map((product_title, i) => ({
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
const d = require('../src/server')._debug;
async function read(page = 1, size = 2, extra = {}, cutLater = true) {
  const search = { query: 'repair shampoo', market: 'US', page_size: size, page, ...extra };
  const raw = await d.searchBeautyExternalSeedProductsMainline({ search, cutLater });
  assert.equal(raw.metadata.query_source, 'agent_products_beauty_external_seed_mainline');
  const responseBody = d.refineBeautyFindProductsMultiResponseBody(raw, search.query);
  const result = d.enforceFindProductsMultiRequestedPageSize({ responseBody, searchParams: search, queryText: search.query });
  assert.ok(result.products.every(p => p.source === 'canonical_chain' && p.platform === 'external_seed'));
  return result;
}
const titles = response => response.products.map(p => p.title);

test('literal support can cross the page cut without re-admitting, losing or duplicating rows', async t => {
  process.env.DATABASE_URL = 'postgres://fixture.invalid';
  t.after(() => { delete process.env.DATABASE_URL; delete process.env[flag]; });
  const baseline = await read(1, 10);
  const old = titles(baseline);
  assert.equal(old.length, labels.length);
  assert.ok(old.indexOf('Repair Shampoo') >= 2);
  assert.deepEqual(titles(await read(1, 2, { [flag]: '1' })), old.slice(0, 2));
  process.env[flag] = '1';
  const full = await read(1, 10);
  const ordered = titles(full);
  assert.equal(ordered[0], 'Repair Shampoo');
  assert.deepEqual(ordered.slice().sort(), old.slice().sort());
  assert.equal(full.total, baseline.total);
  assert.deepEqual(full.metadata.search_quality_tier_counts, baseline.metadata.search_quality_tier_counts);
  assert.deepEqual(full.metadata.search_quality_contract, baseline.metadata.search_quality_contract);
  for (const cutLater of [false, true]) {
    const pages = [];
    for (let page = 1; page <= 4; page++) pages.push(...titles(await read(page, 2, {}, cutLater)));
    assert.deepEqual(pages, ordered);
  }
  timeout = true;
  const partial = await read(1, 10);
  assert.equal(partial.metadata.primary_recall_degraded, true);
  assert.deepEqual(titles(partial), old);
  delete process.env[flag];
  assert.deepEqual(titles(await read(1, 10)), old);
});

test('a title alone cannot promote a held, ambiguous or out-of-stock offer', async t => {
  process.env.DATABASE_URL = 'postgres://fixture.invalid';
  t.after(() => { overrides = {}; delete process.env.DATABASE_URL; delete process.env[flag]; });
  for (overrides of [
    { availability: 'preorder' }, { availability: 'out_of_stock' }, { availability: 'unknown' },
    { inventory_quantity: 0 }, { inventory_quantity: -1 }, { available: false }, { inStock: false },
    { product_title: '', source_product_id: 'repair shampoo' }, { brand: 'Sample', product_title: 'Sample Repair Shampoo' },
    { brand: 'Free Gift', product_title: 'Free Gift Repair Shampoo' }, { offer_id: null }, { product_image_url: null },
    { canonical_url: null }, { offer_catalog_track: 'citation' }, { offer_payload: { transaction_ready: false } },
    { offer_payload: { commerce_suppressed: true } }, { offer_payload: { inventory: { availableQuantity: 0 } } },
    { product_payload: { availability: { in_stock: false } } }, { requested_option_confirmed: false },
    { offer_payload: { availableForSale: false } }, { product_payload: { external_seed: { commerce_suppressed: true } } },
    { offer_payload: { currentlyNotInStock: true } }, { currently_not_in_stock: 'false' },
    { offer_payload: { inventory: { quantityAvailable: 0 } } }, { quantity_available: -1 },
    { product_payload: { commerceFactsV1: { availability: { inventory: { stockQuantity: 0 } } } } },
    { offer_payload: { commerce_facts_v1: { currently_not_in_stock: true } } },
    { offer_payload: { stockStatus: 'preorder' } }, { offer_payload: { availableForSale: null } },
    { offer_readiness_tier: null }, { offer_readiness_tier: 'not_ready' }, { offer_mode: 'discovery_only' },
    { offer_mode: 'merchant_checkout', offer_readiness_tier: 'referral_only' }, { variants_incomplete: true },
  ]) {
    delete process.env[flag];
    const before = titles(await read(1, 10));
    process.env[flag] = '1';
    assert.deepEqual(titles(await read(1, 10)), before, JSON.stringify(overrides));
  }
});
