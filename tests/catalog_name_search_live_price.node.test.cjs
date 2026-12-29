'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  searchCatalogByName,
  isLivePriceEnabled,
  isConnectedFirstPartyRow,
  LIVE_PRICE_FLAG,
  LIVE_PRICE_BUDGET_FLAG,
  _resetPriceCheckedAtStateForTest,
} = require('../src/services/catalogNameSearch');
const { PRICE_READ_AT } = require('../src/services/searchOldPrice');
const { targetOf } = require('../src/services/liveMerchantSearchPrice');

const NOW_ISO = '2026-12-28T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_ISO = '2026-12-26T12:00:00.000Z'; // 2 days old
const STALE_ISO = '2026-12-10T12:00:00.000Z'; // 18 days old

function makeCatalogRow(overrides = {}) {
  const key = overrides.product_key || `pk_${Math.random().toString(16).slice(2, 10)}`;
  const title = overrides.title || 'Daily Hydrating Serum';
  return {
    source_table: 'catalog_products',
    merchant_id: 'merch_1',
    merchant_name: 'Example Shop',
    product_key: key,
    platform: 'external_seed',
    source_product_id: `sp_${key}`,
    title,
    brand: 'Example',
    product_type: 'Skincare',
    category: 'Skincare',
    category_path: 'beauty/skincare/serum',
    canonical_url: `https://example-shop.com/products/${key}`,
    pivota_canonical_url: null,
    pivota_signature_id: null,
    image_url: 'https://cdn.example-shop.com/img.jpg',
    catalog_track: 'external_referral',
    source_system: 'external_product_seeds_mirror_v1',
    name_norm: title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
    product_payload: {},
    currency: 'USD',
    price: 25,
    availability: 'in_stock',
    inventory_quantity: 10,
    availability_tier: 0,
    ...overrides,
  };
}

function makeSeedRow(overrides = {}) {
  const id = overrides.external_product_id || `ep_${Math.random().toString(16).slice(2, 10)}`;
  return {
    source_table: 'external_product_seeds',
    id: `seed_${id}`,
    external_product_id: id,
    title: 'Everyday Barrier Serum',
    domain: 'seedshop.com',
    canonical_url: `https://seedshop.com/products/${id}`,
    destination_url: `https://seedshop.com/products/${id}`,
    image_url: 'https://cdn.seedshop.com/img.jpg',
    price_amount: '22.00',
    price: 22,
    price_currency: 'USD',
    currency: 'USD',
    availability: 'in_stock',
    attached_product_key: null,
    seed_data: { brand: 'SeedShop', product_type: 'Skincare' },
    ...overrides,
  };
}

function mockQueryWithBudget({ catalogRows = [], seedRows = [], catalogHandler = null, calls = [] } = {}) {
  return async (sql, params, options) => {
    calls.push({ sql, params, options });
    if (sql.includes('FROM catalog_products p')) {
      if (catalogHandler) return catalogHandler(sql, params, options);
      return { rows: catalogRows };
    }
    if (sql.includes('FROM external_product_seeds eps')) {
      return { rows: seedRows };
    }
    return { rows: [] };
  };
}

test('default-off leaves SQL, overlay invocation, and metadata untouched', async () => {
  assert.equal(isLivePriceEnabled({}), false);
  assert.equal(isLivePriceEnabled({ [LIVE_PRICE_FLAG]: 'true' }), false);
  assert.equal(isLivePriceEnabled({ [LIVE_PRICE_FLAG]: 'on' }), false);
  assert.equal(isLivePriceEnabled({ [LIVE_PRICE_FLAG]: '0' }), false);
  assert.equal(isLivePriceEnabled({ [LIVE_PRICE_FLAG]: '1' }), true);

  const calls = [];
  let overlayCalls = 0;
  const res = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: {},
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        calls,
        catalogRows: [makeCatalogRow({ product_key: 'pk_a', title: 'Daily Hydrating Serum' })],
        seedRows: [makeSeedRow({ external_product_id: 'ep_a', title: 'Everyday Hydrating Serum' })],
      }),
      overlayLivePrices: async () => {
        overlayCalls += 1;
        return { products: [] };
      },
    },
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0].sql.includes('price_checked_at'), false);
  assert.equal(calls[0].sql.includes('is_first_party'), false);
  assert.equal(calls[1].sql.includes('extracted_at'), false);
  assert.equal(overlayCalls, 0);
  assert.equal(res.metadata.name_search.live_price, undefined);
  assert.equal(res.metadata.name_search.old_price, undefined);
  assert.equal(res.products.length, 2);
  assert.equal(res.products[0][PRICE_READ_AT], undefined);
  assert.equal(res.products[1][PRICE_READ_AT], undefined);
  assert.equal(res.products[1].merchant_id, undefined);
});

test('SQL selects true price-read timestamps when SEARCH_OLD_PRICE_WITHHOLD is active and ignores catalog snapshot copy', async () => {
  _resetPriceCheckedAtStateForTest();
  const calls = [];
  const res = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: { SEARCH_OLD_PRICE_WITHHOLD: 'shadow' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        calls,
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_fresh',
            title: 'Hydrating Serum Fresh',
            price_checked_at: new Date(FRESH_ISO),
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_stale_snap_trap',
            title: 'Hydrating Serum Snap Trap',
            price_checked_at: STALE_ISO,
            is_first_party: false,
            product_payload: { seed_data: { snapshot: { extracted_at: FRESH_ISO } } },
          }),
          makeCatalogRow({
            product_key: 'pk_null_checked',
            title: 'Hydrating Serum Null Date',
            price_checked_at: null,
            is_first_party: false,
            product_payload: { seed_data: { snapshot: { extracted_at: FRESH_ISO } } },
          }),
          makeCatalogRow({
            product_key: 'pk_unasked_mock',
            title: 'Hydrating Serum Unasked',
            // price_checked_at property intentionally omitted
          }),
        ],
        seedRows: [
          makeSeedRow({
            external_product_id: 'ep_fresh',
            title: 'Hydrating Serum Seed Fresh',
            extracted_at: FRESH_ISO,
          }),
          makeSeedRow({
            external_product_id: 'ep_old',
            title: 'Hydrating Serum Seed Old',
            extracted_at: STALE_ISO,
          }),
          makeSeedRow({
            external_product_id: 'ep_undated',
            title: 'Hydrating Serum Seed Undated',
            extracted_at: null,
          }),
          makeSeedRow({
            external_product_id: 'ep_snap_only',
            title: 'Hydrating Serum Seed Snap',
            seed_data: { brand: 'SeedShop', snapshot: { extracted_at: FRESH_ISO } },
          }),
        ],
      }),
    },
  );

  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /o\.price_checked_at/);
  assert.match(calls[0].sql, /offer\.price_checked_at/);
  assert.match(calls[0].sql, /o\.is_first_party/);
  assert.match(calls[1].sql, /eps\.seed_data->'snapshot'->>'extracted_at' AS extracted_at/);

  const byId = new Map(res.products.map((p) => [p.product_id, p]));
  assert.equal(byId.get('pk_fresh')[PRICE_READ_AT], FRESH_ISO);
  assert.equal(byId.get('pk_stale_snap_trap')[PRICE_READ_AT], STALE_ISO);
  assert.equal(byId.get('pk_null_checked')[PRICE_READ_AT], null);
  assert.equal(byId.get('pk_unasked_mock')[PRICE_READ_AT], undefined);
  assert.equal(byId.get('ep_fresh')[PRICE_READ_AT], FRESH_ISO);
  assert.equal(byId.get('ep_old')[PRICE_READ_AT], STALE_ISO);
  assert.equal(byId.get('ep_undated')[PRICE_READ_AT], null);
  assert.equal(byId.get('ep_snap_only')[PRICE_READ_AT], FRESH_ISO);

  // Shadow mode changes no cards and strips nothing.
  for (const card of res.products) {
    assert.ok(card.price > 0);
    assert.equal(card.commerce_verification, undefined);
  }
  assert.deepEqual(res.metadata.name_search.old_price, {
    mode: 'shadow',
    rows: 8,
    answered: 0,
    fresh: 3,
    old: 2,
    undated: 2,
    unasked: 1,
    unpriced: 0,
    connected_first_party_exempt: 0,
    lose_price: 4,
    withheld_count: 0,
    dropped_for_constraint_count: 0,
  });

  // Symbol never leaks to JSON serialization.
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('priceReadAt'), false);
  assert.equal(serialized.includes(STALE_ISO), false);
});

test('retries catalog query without price_checked_at on Postgres 42703 and serves cards as unasked', async () => {
  _resetPriceCheckedAtStateForTest();
  const calls = [];
  let catalogAttempts = 0;
  try {
    const res = await searchCatalogByName(
      { query: 'hydrating serum', market: 'US' },
      {
        env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' },
        now: () => NOW_MS,
        queryWithBudget: mockQueryWithBudget({
          calls,
          catalogHandler: async (sql) => {
            catalogAttempts += 1;
            if (sql.includes('price_checked_at')) {
              const err = new Error('column o.price_checked_at does not exist');
              err.code = '42703';
              throw err;
            }
            return {
              rows: [
                makeCatalogRow({
                  product_key: 'pk_no_col',
                  title: 'Hydrating Serum Fallback',
                  is_first_party: false,
                }),
              ],
            };
          },
        }),
      },
    );

    assert.equal(catalogAttempts, 2);
    assert.equal(res.success, true);
    assert.equal(res.products.length, 1);
    assert.equal(res.products[0].price, 25);
    assert.equal(res.products[0].commerce_verification, undefined);
    assert.equal(res.metadata.name_search.old_price.unasked, 1);
    assert.equal(res.metadata.name_search.old_price.withheld_count, 0);
  } finally {
    _resetPriceCheckedAtStateForTest();
  }
});

test('NAME_SEARCH_LIVE_PRICE_ENABLED=1 runs overlay on page > 1 and budget/stock queries with canonical URL hint stripped', async () => {
  const overlayBatches = [];
  const rows = Array.from({ length: 6 }, (_, i) =>
    makeCatalogRow({
      product_key: `pk-${i + 1}`,
      title: `Hydrating Serum 0${i + 1}`,
      price: 25,
    }),
  );
  const res = await searchCatalogByName(
    {
      query: 'hydrating serum',
      market: 'US',
      page: 2,
      page_size: 2,
      price_min: 20,
      price_max: 30,
      in_stock_only: true,
    },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
      overlayLivePrices: async (payload, options) => {
        overlayBatches.push({
          ids: payload.products.map((p) => p.product_id),
          market: options.market,
          targetUrls: payload.products.map((p) => targetOf(p)?.url || null),
        });
        return {
          products: payload.products.map((p) => ({
            ...p,
            price: p.price + 1,
            price_source: 'merchant_live',
            price_as_of: NOW_ISO,
          })),
          metadata: {
            live_merchant_price: {
              verified_count: payload.products.length,
              cache_hit_count: 0,
              drift_count: payload.products.length,
              gone_count: 0,
              dropped_gone_count: 0,
              deadline_exceeded: false,
            },
          },
        };
      },
    },
  );

  assert.equal(overlayBatches.length, 1);
  assert.deepEqual(overlayBatches[0].ids, ['pk-1', 'pk-2', 'pk-3', 'pk-4']);
  assert.equal(overlayBatches[0].market, 'US');
  // Catalog rows receive a merchant_canonical_url hint compatible with liveMerchantSearchPrice.targetOf, then cleaned.
  assert.deepEqual(overlayBatches[0].targetUrls, [
    'https://example-shop.com/products/pk-1.json',
    'https://example-shop.com/products/pk-2.json',
    'https://example-shop.com/products/pk-3.json',
    'https://example-shop.com/products/pk-4.json',
  ]);
  assert.equal(res.page, 2);
  assert.equal(res.page_size, 2);
  assert.equal(res.has_more, true);
  assert.equal(res.total, 6);
  assert.deepEqual(res.products.map((p) => p.product_id), ['pk-3', 'pk-4']);
  assert.deepEqual(res.products.map((p) => p.price), [26, 26]);
  assert.equal(res.products[0].merchant_canonical_url, undefined);
  assert.equal(res.products[0].price_source, 'merchant_live');
  assert.equal(res.metadata.name_search.live_price.verified_count, 4);
  assert.equal(res.metadata.name_search.live_price.rounds, 1);
});

test('batches page_size > 20 in chunks of 20 so every card on the served page is checked live', async () => {
  const chunkSizes = [];
  const rows = Array.from({ length: 25 }, (_, i) =>
    makeCatalogRow({
      product_key: `pk_${String(i + 1).padStart(2, '0')}`,
      title: `Hydrating Serum ${String(i + 1).padStart(2, '0')}`,
      price: 20,
    }),
  );
  const res = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', page: 1, page_size: 25 },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
      overlayLivePrices: async (payload) => {
        chunkSizes.push(payload.products.length);
        return {
          products: payload.products.map((p) => ({
            ...p,
            price_source: 'merchant_live',
            price_as_of: NOW_ISO,
          })),
          metadata: { live_merchant_price: { verified_count: payload.products.length } },
        };
      },
    },
  );

  assert.deepEqual(chunkSizes, [20, 5]);
  assert.equal(res.page_size, 25);
  assert.equal(res.has_more, false);
  assert.equal(res.metadata.name_search.live_price.checked_count, 25);
  assert.equal(res.metadata.name_search.live_price.verified_count, 25);
  assert.equal(res.metadata.name_search.live_price.rounds, 2);
});

test('drops gone, out-of-range price, wrong-currency, and out-of-stock cards after live overlay and backfills accurately', async () => {
  const rows = [
    makeCatalogRow({ product_key: 'pk_1', title: 'Hydrating Serum 1', price: 25 }), // gone (omitted)
    makeCatalogRow({ product_key: 'pk_2', title: 'Hydrating Serum 2', price: 25 }), // live price -> 45 (> max 30)
    makeCatalogRow({ product_key: 'pk_3', title: 'Hydrating Serum 3', price: 25 }), // live price -> 10 (< min 15)
    makeCatalogRow({ product_key: 'pk_4', title: 'Hydrating Serum 4', price: 25 }), // live currency -> EUR
    makeCatalogRow({ product_key: 'pk_5', title: 'Hydrating Serum 5', price: 25 }), // live in_stock -> false
    makeCatalogRow({ product_key: 'pk_6', title: 'Hydrating Serum 6', price: 25 }), // live availability -> out_of_stock (stale in_stock true)
    makeCatalogRow({ product_key: 'pk_7', title: 'Hydrating Serum 7', price: 25 }), // kept ($24)
    makeCatalogRow({ product_key: 'pk_8', title: 'Hydrating Serum 8', price: 25 }), // kept ($29)
    makeCatalogRow({ product_key: 'pk_9', title: 'Hydrating Serum 9', price: 25 }), // unchecked remainder
  ];

  const seenBatches = [];
  const res = await searchCatalogByName(
    {
      query: 'hydrating serum',
      market: 'US',
      page: 1,
      page_size: 2,
      price_min: 15,
      price_max: 30,
      in_stock_only: true,
    },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
      overlayLivePrices: async (payload) => {
        seenBatches.push(payload.products.map((p) => p.product_id));
        const out = [];
        for (const p of payload.products) {
          if (p.product_id === 'pk_1') continue; // dropped gone
          if (p.product_id === 'pk_2') out.push({ ...p, price: 45, price_source: 'merchant_live' });
          else if (p.product_id === 'pk_3') out.push({ ...p, price: 10, price_source: 'merchant_live' });
          else if (p.product_id === 'pk_4') out.push({ ...p, price: 25, currency: 'EUR', price_source: 'merchant_live' });
          else if (p.product_id === 'pk_5') out.push({ ...p, in_stock: false, price_source: 'merchant_live' });
          else if (p.product_id === 'pk_6') out.push({ ...p, in_stock: true, availability: 'out_of_stock', price_source: 'merchant_live' });
          else if (p.product_id === 'pk_7') out.push({ ...p, price: 24, price_source: 'merchant_live' });
          else if (p.product_id === 'pk_8') out.push({ ...p, price: 29, price_source: 'merchant_live' });
          else out.push(p);
        }
        return {
          products: out,
          metadata: {
            live_merchant_price: {
              gone_count: payload.products.length - out.length,
              dropped_gone_count: payload.products.length - out.length,
            },
          },
        };
      },
    },
  );

  // Batch 1: pk_1, pk_2 (both dropped) -> Backfill 1: pk_3, pk_4 (both dropped) -> Backfill 2: pk_5, pk_6 (both dropped) -> Backfill 3: pk_7, pk_8 (both kept)
  assert.deepEqual(seenBatches, [
    ['pk_1', 'pk_2'],
    ['pk_3', 'pk_4'],
    ['pk_5', 'pk_6'],
    ['pk_7', 'pk_8'],
  ]);
  assert.deepEqual(res.products.map((p) => p.product_id), ['pk_7', 'pk_8']);
  assert.equal(res.page_size, 2);
  assert.equal(res.total, 3); // 9 - 6 dropped
  assert.equal(res.has_more, true); // pk_9 remains unchecked
  assert.equal(res.metadata.name_search.live_price.dropped_gone_count, 1);
  assert.equal(res.metadata.name_search.live_price.dropped_price_count, 2);
  assert.equal(res.metadata.name_search.live_price.dropped_currency_count, 1);
  assert.equal(res.metadata.name_search.live_price.dropped_stock_count, 2);
  assert.equal(res.metadata.name_search.live_price.backfilled_count, 2);
});

test('fails open to stored rows when live overlay throws, times out, or budget is exhausted', async () => {
  const rows = [
    makeCatalogRow({ product_key: 'pk_1', title: 'Hydrating Serum 1', price: 25 }),
    makeCatalogRow({ product_key: 'pk_2', title: 'Hydrating Serum 2', price: 28 }),
  ];

  // 1. Throws
  const threw = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
      overlayLivePrices: async () => { throw new Error('storefront down'); },
    },
  );
  assert.equal(threw.success, true);
  assert.equal(threw.products.length, 2);
  assert.equal(threw.metadata.name_search.live_price.error_reason, 'overlay_error');

  // 2. Times out under NAME_SEARCH_LIVE_PRICE_BUDGET_MS
  const started = Date.now();
  const timedOut = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: { [LIVE_PRICE_FLAG]: '1', [LIVE_PRICE_BUDGET_FLAG]: '100' },
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
      overlayLivePrices: () => new Promise((resolve) => {
        const t = setTimeout(() => resolve({ products: [] }), 2000);
        t.unref();
      }),
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `expected bounded timeout <1000ms, got ${elapsed}ms`);
  assert.equal(timedOut.success, true);
  assert.equal(timedOut.products.length, 2);
  assert.equal(timedOut.metadata.name_search.live_price.error_reason, 'overlay_timeout');
  assert.equal(timedOut.metadata.name_search.live_price.deadline_exceeded, true);

  // 3. Budget exhausted by DB leaves no time for overlay
  let clock = 1000;
  let overlayCalled = false;
  const exhausted = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', budgetMs: 500 },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      now: () => clock,
      queryWithBudget: async (sql) => {
        if (sql.includes('FROM catalog_products p')) {
          clock += 420;
          return { rows };
        }
        clock += 50; // only 30ms left (< 50ms min)
        return { rows: [] };
      },
      overlayLivePrices: async () => {
        overlayCalled = true;
        return { products: [] };
      },
    },
  );
  assert.equal(overlayCalled, false);
  assert.equal(exhausted.success, true);
  assert.equal(exhausted.products.length, 2);
  assert.equal(exhausted.metadata.name_search.live_price.error_reason, 'budget_exhausted');
});

test('SEARCH_OLD_PRICE_WITHHOLD=on withholds stale/undated external rows while exempting live-answered and connected first-party internal merchants', async () => {
  _resetPriceCheckedAtStateForTest();
  assert.equal(
    isConnectedFirstPartyRow({ source_table: 'catalog_products', catalog_track: 'internal_merchant', is_first_party: true, merchant_id: 'm1' }),
    true,
  );
  assert.equal(
    isConnectedFirstPartyRow({ source_table: 'catalog_products', catalog_track: 'external_referral', is_first_party: true, merchant_id: 'agent_seed::x' }),
    false,
  );
  assert.equal(
    isConnectedFirstPartyRow({ source_table: 'catalog_products', catalog_track: 'internal_merchant', is_first_party: false, merchant_id: 'm1' }),
    false,
  );

  const res = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', page: 1, page_size: 20 },
    {
      env: { [LIVE_PRICE_FLAG]: '1', SEARCH_OLD_PRICE_WITHHOLD: 'on' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_live_rescued',
            title: 'Hydrating Serum Live Rescued',
            price_checked_at: STALE_ISO,
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_cache_rescued',
            title: 'Hydrating Serum Cache Rescued',
            price_checked_at: null,
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_ext_old',
            title: 'Hydrating Serum External Old',
            price_checked_at: STALE_ISO,
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_ext_null',
            title: 'Hydrating Serum External Null',
            price_checked_at: null,
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_ext_first_party_referral',
            title: 'Hydrating Serum Brand Referral Old',
            catalog_track: 'external_referral',
            is_first_party: true,
            price_checked_at: STALE_ISO,
          }),
          makeCatalogRow({
            product_key: 'pk_ext_fresh',
            title: 'Hydrating Serum External Fresh',
            price_checked_at: FRESH_ISO,
            is_first_party: false,
          }),
          makeCatalogRow({
            product_key: 'pk_conn_first_party_null',
            title: 'Hydrating Serum Connected 1P Null',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_1',
            is_first_party: true,
            price_checked_at: null,
          }),
          makeCatalogRow({
            product_key: 'pk_conn_first_party_old',
            title: 'Hydrating Serum Connected 1P Old',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_2',
            is_first_party: true,
            price_checked_at: STALE_ISO,
          }),
          makeCatalogRow({
            product_key: 'pk_conn_non_1p_old',
            title: 'Hydrating Serum Connected Non 1P Old',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_3',
            is_first_party: false,
            price_checked_at: STALE_ISO,
          }),
        ],
        seedRows: [
          makeSeedRow({
            external_product_id: 'ep_seed_old',
            title: 'Hydrating Serum Seed Old',
            extracted_at: STALE_ISO,
          }),
          makeSeedRow({
            external_product_id: 'ep_seed_fresh',
            title: 'Hydrating Serum Seed Fresh',
            extracted_at: FRESH_ISO,
          }),
        ],
      }),
      overlayLivePrices: async (payload) => ({
        products: payload.products.map((p) => {
          if (p.product_id === 'pk_live_rescued') {
            return { ...p, price: 29, price_source: 'merchant_live', price_as_of: NOW_ISO };
          }
          if (p.product_id === 'pk_cache_rescued') {
            return { ...p, price: 27, price_source: 'merchant_cache', price_as_of: NOW_ISO };
          }
          return p;
        }),
      }),
    },
  );

  const byId = new Map(res.products.map((p) => [p.product_id, p]));

  // Live and cache answers rescue old/null stored rows.
  assert.equal(byId.get('pk_live_rescued').price, 29);
  assert.equal(byId.get('pk_live_rescued').commerce_verification, undefined);
  assert.equal(byId.get('pk_cache_rescued').price, 27);
  assert.equal(byId.get('pk_cache_rescued').commerce_verification, undefined);

  // Connected first-party internal_merchant rows are exempt even with null/stale price_checked_at.
  for (const id of ['pk_conn_first_party_null', 'pk_conn_first_party_old']) {
    assert.equal(byId.get(id).price, 25, `${id} should keep price`);
    assert.equal(byId.get(id).commerce_verification, undefined);
  }

  // Fresh external rows keep price.
  assert.equal(byId.get('pk_ext_fresh').price, 25);
  assert.equal(byId.get('pk_ext_fresh').commerce_verification, undefined);
  assert.equal(byId.get('ep_seed_fresh').price, 22);
  assert.equal(byId.get('ep_seed_fresh').commerce_verification, undefined);

  // Stale/undated external rows (including brand-direct external_referral with is_first_party=true and non-1P internal) are withheld.
  for (const id of ['pk_ext_old', 'pk_ext_null', 'pk_ext_first_party_referral', 'pk_conn_non_1p_old', 'ep_seed_old']) {
    const card = byId.get(id);
    assert.equal(card.price, undefined, `${id} must lose price`);
    assert.equal(card.currency, undefined, `${id} must lose currency`);
    assert.equal(card.in_stock, undefined, `${id} must lose in_stock`);
    assert.equal(card.availability, undefined, `${id} must lose availability`);
    assert.equal(card[PRICE_READ_AT], undefined, `${id} must clear PRICE_READ_AT`);
    assert.deepEqual(card.commerce_verification, {
      required: true,
      status: 'live_quote_required',
      reasons: ['stale_snapshot'],
      price_trusted: false,
      availability_trusted: false,
    });
  }

  assert.deepEqual(res.metadata.name_search.old_price, {
    mode: 'on',
    rows: 11,
    answered: 2,
    fresh: 2,
    old: 4,
    undated: 1,
    unasked: 0,
    unpriced: 0,
    connected_first_party_exempt: 2,
    lose_price: 5,
    withheld_count: 5,
    dropped_for_constraint_count: 0,
  });

  // Partner wire shaper strips internal metadata.name_search completely.
  const { partnerSearchAnswer } = await import('../mcp-server/src/partnerSearchAnswer.js');
  const wire = partnerSearchAnswer(res, { args: { query: 'hydrating serum', market: 'US' }, shortRows: false });
  assert.equal(wire.metadata.name_search, undefined);
});

test('withheld unpriced rows cannot falsely satisfy explicit price_min, price_max, or in_stock_only filters', async () => {
  _resetPriceCheckedAtStateForTest();
  const rows = [
    makeCatalogRow({ product_key: 'pk_1_stale', title: 'Hydrating Serum 1', price: 20, price_checked_at: STALE_ISO }),
    makeCatalogRow({ product_key: 'pk_2_fresh', title: 'Hydrating Serum 2', price: 24, price_checked_at: FRESH_ISO }),
    makeCatalogRow({ product_key: 'pk_3_fresh', title: 'Hydrating Serum 3', price: 26, price_checked_at: FRESH_ISO }),
  ];

  // With price_max: stale withheld row is dropped and backfilled with fresh row.
  const capped = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', page: 1, page_size: 2, price_max: 30 },
    {
      env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
    },
  );
  assert.deepEqual(capped.products.map((p) => p.product_id), ['pk_2_fresh', 'pk_3_fresh']);
  assert.equal(capped.page_size, 2);
  assert.equal(capped.total, 2);
  assert.equal(capped.has_more, false);
  assert.equal(capped.metadata.name_search.old_price.dropped_for_constraint_count, 1);

  // With only stale rows and explicit price_min: returns honest empty filtered_out.
  const allStale = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', page: 1, page_size: 2, price_min: 10 },
    {
      env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: [rows[0]] }),
    },
  );
  assert.deepEqual(allStale.products, []);
  assert.equal(allStale.empty_reason, 'filtered_out');
  assert.equal(allStale.page_size, 0);
  assert.equal(allStale.total, 0);
  assert.equal(allStale.metadata.name_search.old_price.dropped_for_constraint_count, 1);
  assert.equal(allStale.metadata.name_search.old_price.rows, 0);

  // With in_stock_only and stale row: withheld stock cannot satisfy in_stock_only.
  const stockOnly = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', page: 1, page_size: 2, in_stock_only: true },
    {
      env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: rows }),
    },
  );
  assert.deepEqual(stockOnly.products.map((p) => p.product_id), ['pk_2_fresh', 'pk_3_fresh']);
  assert.equal(stockOnly.has_more, false);
  assert.equal(stockOnly.metadata.name_search.old_price.dropped_for_constraint_count, 1);
});

test('sandbox disables SEARCH_OLD_PRICE_WITHHOLD via oldPriceMode(env)', async () => {
  const res = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: { PIVOTA_ENV: 'sandbox', SEARCH_OLD_PRICE_WITHHOLD: 'on' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [makeCatalogRow({ product_key: 'pk_sbx', title: 'Hydrating Serum', price_checked_at: STALE_ISO })],
      }),
    },
  );
  assert.equal(res.products.length, 1);
  assert.equal(res.products[0].price, 25);
  assert.equal(res.products[0].commerce_verification, undefined);
  assert.equal(res.metadata.name_search.old_price, undefined);
});

test('sold-out $199 variant never displays $5 sibling price across seeds, catalog rows, or live overlay (#2917)', async () => {
  const soldOutPinnedSeed = makeSeedRow({
    external_product_id: 'ep_dryer_199',
    title: 'Ionic Hair Dryer',
    canonical_url: 'https://dryer-shop.com/products/ionic-hair-dryer?variant=199001',
    destination_url: 'https://dryer-shop.com/products/ionic-hair-dryer?variant=199001',
    price_amount: '5.00',
    price: 5,
    availability: 'in_stock',
    seed_data: {
      brand: 'DryerCo',
      variants: [
        { variant_id: '199001', title: 'Dryer Unit', price_amount: '199.00', price_currency: 'USD', available: false },
        { variant_id: '5001', title: 'Nozzle Cap', price_amount: '5.00', price_currency: 'USD', available: true },
      ],
    },
  });

  const conflictingSeed = makeSeedRow({
    external_product_id: 'ep_conflict_var',
    title: 'Ionic Hair Dryer Pro',
    canonical_url: 'https://dryer-shop.com/products/ionic-hair-dryer-pro?variant=199001',
    destination_url: 'https://dryer-shop.com/products/ionic-hair-dryer-pro?variant=5001',
    price_amount: '5.00',
    price: 5,
    availability: 'in_stock',
  });

  const mismatchedSkuCatalogRow = makeCatalogRow({
    product_key: 'pk_mismatched_sku',
    title: 'Ionic Hair Dryer Travel',
    name_norm: 'ionic hair dryer travel',
    canonical_url: 'https://dryer-shop.com/products/ionic-hair-dryer-travel?variant=199001',
    source_variant_id: '5001', // sibling SKU offer returned by mock
    price: 5,
    availability: 'in_stock',
  });

  const exactSoldOutCatalogRow = makeCatalogRow({
    product_key: 'pk_exact_199',
    title: 'Ionic Hair Dryer Studio',
    name_norm: 'ionic hair dryer studio',
    canonical_url: 'https://dryer-shop.com/products/ionic-hair-dryer-studio?variant=199002',
    source_variant_id: '199002',
    price: 199,
    availability: 'out_of_stock',
    inventory_quantity: 0,
    availability_tier: 1,
  });

  // 1. Default-off search: sold-out $199 pinned seed uses $199 + in_stock:false (never $5), and conflicts/mismatched SKUs drop.
  const baseRes = await searchCatalogByName(
    { query: 'hair dryer', market: 'US' },
    {
      env: {},
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [mismatchedSkuCatalogRow, exactSoldOutCatalogRow],
        seedRows: [soldOutPinnedSeed, conflictingSeed],
      }),
    },
  );
  const byId = new Map(baseRes.products.map((p) => [p.product_id, p]));
  assert.equal(byId.has('ep_conflict_var'), false);
  assert.equal(byId.has('pk_mismatched_sku'), false);
  assert.equal(byId.get('ep_dryer_199').price, 199);
  assert.equal(byId.get('ep_dryer_199').in_stock, false);
  assert.equal(byId.get('ep_dryer_199').source_variant_id, '199001');
  assert.equal(byId.get('pk_exact_199').price, 199);
  assert.equal(byId.get('pk_exact_199').in_stock, false);
  assert.equal(byId.get('pk_exact_199').source_variant_id, '199002');

  // 2. Under in_stock_only or price_max=50, neither sold-out $199 variant leaks via the $5 sibling price.
  const stockFiltered = await searchCatalogByName(
    { query: 'hair dryer', market: 'US', in_stock_only: true },
    {
      env: {},
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [exactSoldOutCatalogRow],
        seedRows: [soldOutPinnedSeed],
      }),
    },
  );
  assert.deepEqual(stockFiltered.products, []);

  // 3. Live overlay returning a mismatched sibling variant_id ($5) on a bound $199 variant card is rejected.
  const overlayGuardRes = await searchCatalogByName(
    { query: 'hair dryer', market: 'US' },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [exactSoldOutCatalogRow],
        seedRows: [],
      }),
      overlayLivePrices: async (payload) => ({
        products: payload.products.map((p) => ({
          ...p,
          price: 5,
          source_variant_id: '5001',
          price_source: 'merchant_live',
        })),
      }),
    },
  );
  assert.equal(overlayGuardRes.products[0].price, 199);
  assert.equal(overlayGuardRes.products[0].in_stock, false);
  assert.equal(overlayGuardRes.products[0].source_variant_id, '199002');
});

test('Wave 5-6 recheck regressions: variant aliases/conflicts, live handle/GID/stock, sandbox, pagination, and SQL binds (#2917)', async () => {
  const { overlayLiveMerchantSearchPrices } = require('../src/services/liveMerchantSearchPrice');
  const { sandboxConfigProblems } = require('../src/config/sandbox');
  const { createInMemoryQueryWithBudget, runCatalogNameSearchEval } = require('../src/services/catalogNameSearchEval');
  const evalFixture = require('./fixtures/catalog_name_search_eval_v1.json');

  // 1. SKU alias, embedded conflicting URL, conflicting GID, and duplicate conflicting stock are rejected.
  for (const [label, variants] of [
    ['id-alias', [{ variant_id: '456', sku: '123', price: '5', available: true }]],
    ['id-url', [{ variant_id: '456', url: 'https://shop.example/products/item?variant=123', price: '5', available: true }]],
    ['gid-conflict', [{ id: '123', admin_graphql_api_id: 'gid://shopify/ProductVariant/456', price: '5', available: true }]],
    ['stock-duplicate', [{ variant_id: '123', price: '5', available: true }, { variant_id: '123', price: '5', available: false }]],
  ]) {
    const seed = makeSeedRow({
      external_product_id: `ep_${label}`,
      title: 'Hydrating Serum',
      canonical_url: 'https://shop.example/products/item?variant=123',
      destination_url: 'https://shop.example/products/item?variant=123',
      price_amount: '5.00',
      price: 5,
      availability: 'in_stock',
      seed_data: { variants_incomplete: true, variants },
    });
    const res = await searchCatalogByName(
      { query: 'hydrating serum', market: 'US', in_stock_only: true, price_max: 25 },
      { env: {}, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ seedRows: [seed] }) },
    );
    assert.deepEqual(res.products, [], label);
  }

  // 2. Live .json rejects wrong handle & wrong GID, and marks sold-out pinned / all-sold-out unscoped items out of stock.
  for (const [label, url, handle, variants] of [
    ['sold', 'https://shop.example/products/sold?variant=123', 'sold', [
      { id: 123, available: false, price: '199.00', price_currency: 'USD' },
      { id: 456, available: true, price: '5.00', price_currency: 'USD' },
    ]],
    ['wrong-gid', 'https://shop.example/products/gid?variant=123', 'gid', [
      { id: 123, available: true, price: '17.00', price_currency: 'USD', admin_graphql_api_id: 'gid://shopify/ProductVariant/456' },
    ]],
    ['wrong-handle', 'https://shop.example/products/expected?variant=123', 'unrelated', [
      { id: 123, available: true, price: '17.00', price_currency: 'USD' },
    ]],
    ['all-sold-unscoped', 'https://shop.example/products/noid', 'noid', [
      { id: 123, available: false, price: '17.00', price_currency: 'USD' },
      { id: 456, available: false, price: '17.00', price_currency: 'USD' },
    ]],
  ]) {
    const staleRow = makeCatalogRow({
      product_key: `pk_${label}`,
      title: 'Hydrating Serum',
      canonical_url: url,
      source_variant_id: url.includes('variant=123') ? '123' : undefined,
      price: 20,
      availability: 'in_stock',
      inventory_quantity: 5,
      price_checked_at: STALE_ISO,
    });
    const res = await searchCatalogByName(
      { query: 'hydrating serum', market: 'US', in_stock_only: true },
      {
        env: { [LIVE_PRICE_FLAG]: '1', SEARCH_OLD_PRICE_WITHHOLD: 'on' },
        now: () => NOW_MS,
        queryWithBudget: mockQueryWithBudget({ catalogRows: [staleRow] }),
        overlayLivePrices: (payload, opts) =>
          overlayLiveMerchantSearchPrices(payload, {
            ...opts,
            fetchImpl: async () => Response.json({ product: { handle, variants } }),
          }),
      },
    );
    assert.deepEqual(res.products, [], label);
  }

  // 3. Sandbox blocks live reads AND sandboxConfigProblems reports NAME_SEARCH_LIVE_PRICE_ENABLED.
  const sbxEnv = { PIVOTA_ENV: 'sandbox', [LIVE_PRICE_FLAG]: '1' };
  assert.ok(sandboxConfigProblems(sbxEnv).some((s) => s.includes('NAME_SEARCH_LIVE_PRICE_ENABLED')));
  let sbxCalls = 0;
  await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: sbxEnv,
      now: () => NOW_MS,
      queryWithBudget: mockQueryWithBudget({ catalogRows: [makeCatalogRow({ product_key: 'pk_sbx_live', title: 'Hydrating Serum' })] }),
      overlayLivePrices: async (payload) => { sbxCalls += 1; return payload; },
    },
  );
  assert.equal(sbxCalls, 0);

  // 4. Pagination with SEARCH_OLD_PRICE_WITHHOLD=on never repeats items on page 2 or changes total.
  const pageRows = [
    makeCatalogRow({ product_key: 'a', title: 'Hydrating Serum A', canonical_url: 'https://shop.example/products/a', price_checked_at: STALE_ISO }),
    ...['b', 'c', 'd', 'e'].map((id) =>
      makeCatalogRow({ product_key: id, title: `Hydrating Serum ${id.toUpperCase()}`, canonical_url: `https://shop.example/products/${id}`, price_checked_at: FRESH_ISO }),
    ),
  ];
  const p1 = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', in_stock_only: true, page: 1, page_size: 2 },
    { env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' }, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ catalogRows: pageRows }) },
  );
  const p2 = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', in_stock_only: true, page: 2, page_size: 2 },
    { env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' }, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ catalogRows: pageRows }) },
  );
  assert.deepEqual(p1.products.map((p) => p.product_id), ['b', 'c']);
  assert.deepEqual(p2.products.map((p) => p.product_id), ['d', 'e']);
  assert.equal(p1.total, 4);
  assert.equal(p2.total, 4);

  // 5. All 209 eval queries bind contiguous $1..$k SQL placeholders, and partial secondary-query failure counts as degraded.
  const sim = createInMemoryQueryWithBudget(evalFixture.corpus);
  for (const qs of Object.values(evalFixture.suites)) {
    for (const q of qs) {
      await searchCatalogByName(
        { query: q.query, market: q.market, page_size: 10 },
        {
          env: {},
          now: () => 0,
          queryWithBudget: async (sql, params, opts) => {
            const positions = new Set(Array.from(sql.matchAll(/\$(\d+)/g), (m) => Number(m[1])));
            assert.equal(positions.size, params.length, `SQL param gap on ${q.id}: ${q.query}`);
            return sim(sql, params, opts);
          },
        },
      );
    }
  }
  let injectedFault = false;
  const partialReport = await runCatalogNameSearchEval({
    fixture: { ...evalFixture, suites: { exact_beauty_64: [evalFixture.suites.exact_beauty_64[0]] } },
    suite: 'exact_beauty_64',
    env: { [LIVE_PRICE_FLAG]: '1' },
    queryWithBudget: async (sql, params, opts) => {
      if (!injectedFault && sql.includes('FROM external_product_seeds eps')) {
        injectedFault = true;
        throw new Error('simulated secondary failure');
      }
      return sim(sql, params, opts);
    },
  });
  assert.equal(partialReport.suites.exact_beauty_64.degraded_queries, 1);
  assert.equal(partialReport.thresholds.passed, false);

  // 6. Supplement regressions: attached_variant_id projection, denials-first stock/money, URL conflict, sold-out foreign/missing price, and live filtered pagination.
  let capturedSeedSql = '';
  await searchCatalogByName(
    { query: 'hydrating serum', market: 'US' },
    {
      env: {},
      now: () => NOW_MS,
      queryWithBudget: async (sql) => {
        if (sql.includes('FROM external_product_seeds eps')) capturedSeedSql = sql;
        return { rows: [] };
      },
    },
  );
  assert.ok(capturedSeedSql.includes('AS attached_variant_id'));
  assert.ok(capturedSeedSql.includes('{snapshot,source_unavailable_v1,status}'));

  const availSeedV = { variant_id: '123', price: '5.00', price_currency: 'USD', available: true };
  const soldSeedV = { variant_id: '123', price: '199.00', price_currency: 'USD', available: false };
  const sibSeedV = { variant_id: '456', price: '5.00', price_currency: 'USD', available: true };
  for (const [label, seedRow] of [
    ['attached-pin-sold', makeSeedRow({
      id: 'sup_1', canonical_url: 'https://shop.example/products/s1', destination_url: 'https://shop.example/products/s1',
      attached_variant_id: '123', price: 5, currency: 'USD', seed_data: { variants: [soldSeedV, sibSeedV] },
    })],
    ['snapshot-pin-sold', makeSeedRow({
      id: 'sup_2', canonical_url: 'https://shop.example/products/s2', destination_url: 'https://shop.example/products/s2',
      price: 5, currency: 'USD', seed_data: { variants: [soldSeedV, sibSeedV], snapshot: { attached_variant_id: '123' } },
    })],
    ['dup-no-url', makeSeedRow({
      id: 'sup_3', canonical_url: 'https://shop.example/products/s3', destination_url: 'https://shop.example/products/s3',
      price: 5, currency: 'USD', seed_data: { variants: [availSeedV, { ...availSeedV, available: false }] },
    })],
    ['nested-money-current', makeSeedRow({
      id: 'sup_4', canonical_url: 'https://shop.example/products/s4?variant=123', destination_url: 'https://shop.example/products/s4?variant=123',
      price: 5, currency: 'USD', seed_data: { variants: [{ ...availSeedV, price: { currencyCode: 'SGD', current: { amount: '5.00' } } }] },
    })],
    ['snapshot-disagrees', makeSeedRow({
      id: 'sup_5', canonical_url: 'https://shop.example/products/s5?variant=123', destination_url: 'https://shop.example/products/s5?variant=123',
      price: 5, currency: 'USD', seed_data: { variants: [availSeedV], snapshot: { variants: [soldSeedV] } },
    })],
    ['camel-id-alias', makeSeedRow({
      id: 'sup_6', canonical_url: 'https://shop.example/products/s6?variant=123', destination_url: 'https://shop.example/products/s6?variant=123',
      price: 5, currency: 'USD', seed_data: { variants: [{ ...availSeedV, variantId: '456' }] },
    })],
    ['conflicting-urls', makeSeedRow({
      id: 'sup_7', canonical_url: 'https://shop.example/products/s7?variant=123', destination_url: 'https://other.example/products/unrelated?variant=123',
      price: 5, currency: 'USD', seed_data: { variants: [availSeedV] },
    })],
  ]) {
    const out = await searchCatalogByName(
      { query: 'hydrating serum', market: 'US', in_stock_only: true, price_max: 25 },
      { env: {}, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ seedRows: [seedRow] }) },
    );
    assert.deepEqual(out.products, [], label);
  }

  // Sold-out live variant with foreign currency, missing currency, missing price, or stock denial aliases still vetoes stock.
  for (const [label, liveVariant] of [
    ['foreign-sold', { id: 123, available: false, price: '20.00', price_currency: 'SGD' }],
    ['missing-ccy-sold', { id: 123, available: false, price: '20.00', price_currency: null }],
    ['missing-price-sold', { id: 123, available: false, price: null, price_currency: 'USD' }],
    ['qty-zero', { id: 123, available: true, quantityAvailable: 0, price: '20.00', price_currency: 'USD' }],
    ['not-in-stock-flag', { id: 123, available: true, currentlyNotInStock: true, price: '20.00', price_currency: 'USD' }],
  ]) {
    const rowIn = makeCatalogRow({
      product_key: `pk_${label}`,
      title: 'Hydrating Serum',
      canonical_url: `https://shop.example/products/${label}?variant=123`,
      source_variant_id: '123',
      price: 20,
      availability: 'in_stock',
      inventory_quantity: 5,
      price_checked_at: FRESH_ISO,
    });
    const out = await searchCatalogByName(
      { query: 'hydrating serum', market: 'US', in_stock_only: true },
      {
        env: { [LIVE_PRICE_FLAG]: '1', SEARCH_OLD_PRICE_WITHHOLD: 'on' },
        now: () => NOW_MS,
        queryWithBudget: mockQueryWithBudget({ catalogRows: [rowIn] }),
        overlayLivePrices: (payload, opts) =>
          overlayLiveMerchantSearchPrices(payload, {
            ...opts,
            fetchImpl: async () => Response.json({ product: { handle: label, variants: [liveVariant] } }),
          }),
      },
    );
    assert.deepEqual(out.products, [], label);
  }

  // Live filtered pagination across pages 1..3 keeps stable total=4, disjoint pages, and accurate has_more.
  const fiveRows = ['pa', 'pb', 'pc', 'pd', 'pe'].map((id) =>
    makeCatalogRow({
      product_key: id,
      title: `Hydrating Serum ${id.toUpperCase()}`,
      canonical_url: `https://shop.example/products/${id}?variant=123`,
      source_variant_id: '123',
      price: 20,
      availability: 'in_stock',
      inventory_quantity: 5,
      price_checked_at: STALE_ISO,
    }),
  );
  const runLivePage = (page) =>
    searchCatalogByName(
      { query: 'hydrating serum', market: 'US', in_stock_only: true, page, page_size: 2 },
      {
        env: { [LIVE_PRICE_FLAG]: '1', SEARCH_OLD_PRICE_WITHHOLD: 'on' },
        now: () => NOW_MS,
        queryWithBudget: mockQueryWithBudget({ catalogRows: fiveRows }),
        overlayLivePrices: (payload, opts) =>
          overlayLiveMerchantSearchPrices(payload, {
            ...opts,
            fetchImpl: async (u) => {
              const h = u.split('/').at(-1).split('.')[0];
              return Response.json({
                product: { handle: h, variants: [{ id: 123, available: h !== 'pa', price: '17.00', price_currency: 'USD' }] },
              });
            },
          }),
      },
    );
  const lp1 = await runLivePage(1);
  const lp2 = await runLivePage(2);
  const lp3 = await runLivePage(3);
  assert.deepEqual(lp1.products.map((p) => p.product_id), ['pb', 'pc']);
  assert.deepEqual(lp2.products.map((p) => p.product_id), ['pd', 'pe']);
  assert.deepEqual(lp3.products.map((p) => p.product_id), []);
  assert.equal(lp1.total, 4);
  assert.equal(lp2.total, 4);
  assert.equal(lp3.total, 4);
  assert.equal(lp1.has_more, true);
  assert.equal(lp2.has_more, false);
  assert.equal(lp3.has_more, false);

  // 7. Fallback pivota_canonical_url ?variant= pin and conflicting card source_variant_id vs URL ?variant= never verify or serve sibling prices.
  const pivotaFallbackSold = makeCatalogRow({
    product_key: 'pk_piv_fallback_sold',
    title: 'Hydrating Serum',
    canonical_url: null,
    pivota_canonical_url: 'https://shop.example/products/mint?variant=407',
    source_variant_id: '416',
    price: 5,
    availability: 'in_stock',
  });
  const pivOut = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', in_stock_only: true, price_max: 25 },
    { env: {}, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ catalogRows: [pivotaFallbackSold] }) },
  );
  assert.deepEqual(pivOut.products, []);

  let conflictLiveCalls = 0;
  const conflictOverlay = await overlayLiveMerchantSearchPrices(
    {
      products: [
        {
          product_id: 'serum_conflict',
          source_variant_id: '416',
          destination_url: 'https://shop.example/products/serum-conflict?variant=407',
          product_url: 'https://shop.example/products/serum-conflict?variant=407',
          canonical_url: 'https://shop.example/products/serum-conflict?variant=407',
          price: 9,
          currency: 'USD',
          in_stock: true,
        },
      ],
    },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      market: 'US',
      fetchImpl: async () => {
        conflictLiveCalls += 1;
        return Response.json({
          product: {
            handle: 'serum-conflict',
            variants: [
              { id: 407, available: false, price: '199.00', price_currency: 'USD' },
              { id: 416, available: true, price: '5.00', price_currency: 'USD' },
            ],
          },
        });
      },
    },
  );
  assert.equal(conflictLiveCalls, 0);
  assert.notEqual(conflictOverlay.products[0]?.price_source, 'merchant_live');

  // 8. Unselected non-empty canonical_url/destination_url never masks a contradictory ?variant= in pivota_canonical_url.
  const unselectedCanonWithSoldPivota = makeCatalogRow({
    product_key: 'pk_unselected_canon_sold_pivota',
    title: 'Hydrating Serum',
    canonical_url: 'https://shop.example/products/mint',
    pivota_canonical_url: 'https://shop.example/products/mint?variant=407',
    source_variant_id: '416',
    price: 5,
    availability: 'in_stock',
  });
  const unselectedOut = await searchCatalogByName(
    { query: 'hydrating serum', market: 'US', in_stock_only: true, price_max: 25 },
    { env: {}, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ catalogRows: [unselectedCanonWithSoldPivota] }) },
  );
  assert.deepEqual(unselectedOut.products, []);

  let unselectedLiveCalls = 0;
  const unselectedOverlay = await overlayLiveMerchantSearchPrices(
    {
      products: [
        {
          product_id: 'serum_unselected',
          source_variant_id: '416',
          destination_url: 'https://shop.example/products/serum-unselected',
          pivota_canonical_url: 'https://shop.example/products/serum-unselected?variant=407',
          product_url: 'https://shop.example/products/serum-unselected',
          canonical_url: 'https://shop.example/products/serum-unselected',
          price: 9,
          currency: 'USD',
          in_stock: true,
        },
      ],
    },
    {
      env: { [LIVE_PRICE_FLAG]: '1' },
      market: 'US',
      fetchImpl: async () => {
        unselectedLiveCalls += 1;
        return Response.json({
          product: {
            handle: 'serum-unselected',
            variants: [
              { id: 407, available: false, price: '199.00', price_currency: 'USD' },
              { id: 416, available: true, price: '5.00', price_currency: 'USD' },
            ],
          },
        });
      },
    },
  );
  assert.equal(unselectedLiveCalls, 0);
  assert.notEqual(unselectedOverlay.products[0]?.price_source, 'merchant_live');
});

require('./_support/catalogVariantPinCases.cjs')((row) => searchCatalogByName(
  { query: 'barrier serum', market: 'US', in_stock_only: true },
  { env: {}, now: () => NOW_MS, queryWithBudget: mockQueryWithBudget({ catalogRows: [makeCatalogRow(row)] }) },
));
