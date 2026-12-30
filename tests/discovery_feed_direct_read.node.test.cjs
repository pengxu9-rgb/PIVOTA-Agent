'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isDiscoveryFeedDirectReadEnabled,
  isDiscoveryFeedSkipServingIndexEnabled,
  shouldSkipDiscoveryServingIndex,
  readDiscoveryFeedDirectCandidates,
} = require('../src/services/discoveryFeedDirectRead');
const {
  getDiscoveryFeed,
  _internals: feedInternals,
} = require('../src/services/discoveryFeed');
const {
  SCHEMA_VERSION,
  auditGatewayEnvSettings,
  formatMarkdownReport,
} = require('../scripts/audit_gateway_env_settings.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');

const SG_WARMUP_QUERIES = [
  'beauty skincare serum',
  'niacinamide serum',
  'vitamin c serum',
  'barrier moisturizer',
  'gentle cleanser sunscreen',
];

function makeCatalogRow(overrides = {}) {
  return {
    source_table: 'catalog_products',
    merchant_id: 'merch_obs_glow',
    merchant_name: 'Glow Lab',
    merchant_status: 'observed',
    product_key: 'pk_glow_serum_sg',
    platform: 'external_seed',
    source_product_id: 'ext_glow_serum_sg',
    title: 'Hydrating Niacinamide 10% Serum',
    brand: 'Glow Lab',
    product_type: 'Serum',
    category: 'Skincare',
    category_path: 'Beauty > Skincare > Serum',
    canonical_url: 'https://glow.example/products/niacinamide-serum',
    pivota_canonical_url: 'https://pivota.cc/p/sig_glow_1',
    pivota_signature_id: 'sig_00000000000000000000000000000001',
    image_url: 'https://cdn.glow.example/niacinamide.jpg',
    catalog_track: 'external_referral',
    source_system: 'external_product_seeds_mirror_v1',
    name_norm: 'hydrating niacinamide 10 serum',
    product_payload: {},
    suppressed_at: null,
    sync_status: 'live',
    serving_eligible: true,
    currency: 'SGD',
    price: 38,
    availability: 'in_stock',
    inventory_quantity: 14,
    availability_tier: 0,
    ...overrides,
  };
}

function makeSeedRow(overrides = {}) {
  return {
    source_table: 'external_product_seeds',
    id: 'seed_1',
    external_product_id: 'ext_barrier_cream_sg',
    title: 'Ceramide Barrier Moisturizer',
    domain: 'skin.example',
    canonical_url: 'https://skin.example/products/barrier-moisturizer',
    destination_url: 'https://skin.example/products/barrier-moisturizer',
    image_url: 'https://cdn.skin.example/barrier.jpg',
    price_amount: 42,
    price_currency: 'SGD',
    currency: 'SGD',
    availability: 'in_stock',
    attached_product_key: null,
    status: 'active',
    seed_data: {
      brand: 'Skin Lab',
      category: 'Moisturizer',
      product_type: 'Moisturizer',
      snapshot: {
        price_currency: 'SGD',
        price_amount: 42,
        availability: 'in_stock',
      },
    },
    ...overrides,
  };
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('direct-read and skip-serving-index flags default off and evaluate per call', () => {
  assert.equal(isDiscoveryFeedDirectReadEnabled({}), false);
  assert.equal(isDiscoveryFeedDirectReadEnabled({ DISCOVERY_FEED_DIRECT_READ_ENABLED: '0' }), false);
  assert.equal(isDiscoveryFeedDirectReadEnabled({ DISCOVERY_FEED_DIRECT_READ_ENABLED: 'false' }), false);
  assert.equal(isDiscoveryFeedDirectReadEnabled({ DISCOVERY_FEED_DIRECT_READ_ENABLED: '1' }), true);
  assert.equal(isDiscoveryFeedDirectReadEnabled({ DISCOVERY_FEED_DIRECT_READ_ENABLED: 'true' }), true);

  assert.equal(isDiscoveryFeedSkipServingIndexEnabled({}), false);
  assert.equal(isDiscoveryFeedSkipServingIndexEnabled({ DISCOVERY_FEED_SKIP_SERVING_INDEX: '1' }), true);

  assert.equal(shouldSkipDiscoveryServingIndex({}), false);
  assert.equal(shouldSkipDiscoveryServingIndex({ DISCOVERY_FEED_SKIP_SERVING_INDEX: '1' }), true);
  assert.equal(shouldSkipDiscoveryServingIndex({ DISCOVERY_FEED_DIRECT_READ_ENABLED: '1' }), true);
});

test('serving-index bypass skips catalogServingIndex without breaking home/browse feed shape', async () => {
  const baseBrowseReq = feedInternals.normalizeDiscoveryRequest({
    surface: 'browse_products',
    page: 1,
    limit: 6,
    debug: true,
    context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
  });

  await withEnv(
    {
      CATALOG_SERVING_INDEX_BASE_URL: 'https://shadow-index.invalid',
      CATALOG_SERVING_INDEX_SHADOW_READ_ENABLED: 'true',
      DISCOVERY_FEED_SKIP_SERVING_INDEX: undefined,
      DISCOVERY_FEED_DIRECT_READ_ENABLED: undefined,
    },
    async () => {
      assert.equal(feedInternals.canRunCatalogServingShadowRead(baseBrowseReq), true);
    },
  );

  await withEnv(
    {
      CATALOG_SERVING_INDEX_BASE_URL: 'https://shadow-index.invalid',
      CATALOG_SERVING_INDEX_SHADOW_READ_ENABLED: 'true',
      DISCOVERY_FEED_SKIP_SERVING_INDEX: '1',
      DISCOVERY_FEED_DIRECT_READ_ENABLED: undefined,
      DISCOVERY_PRODUCTS_SEARCH_BASE_URL: undefined,
      PIVOTA_BACKEND_BASE_URL: undefined,
      PIVOTA_API_BASE: undefined,
      DATABASE_URL: undefined,
    },
    async () => {
      assert.equal(feedInternals.canRunCatalogServingShadowRead(baseBrowseReq), false);

      const response = await getDiscoveryFeed(
        {
          surface: 'home_hot_deals',
          page: 1,
          limit: 2,
          context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
        },
        {
          providerOverrides: {
            external_seeds: async () => [
              {
                merchant_id: 'merch_obs_home',
                product_id: 'home_serum_1',
                title: 'Barrier Repair Serum',
                brand: 'Glow Lab',
                category: 'Skincare',
                product_type: 'Serum',
                price: 28,
                currency: 'USD',
                inventory_quantity: 5,
                status: 'active',
              },
              {
                merchant_id: 'merch_obs_home',
                product_id: 'home_cream_2',
                title: 'Daily Moisture Cream',
                brand: 'Skin Lab',
                category: 'Skincare',
                product_type: 'Cream',
                price: 22,
                currency: 'USD',
                inventory_quantity: 4,
                status: 'active',
              },
            ],
            internal_catalog: async () => [],
          },
        },
      );

      assert.equal(response.status, 'success');
      assert.equal(response.success, true);
      assert.equal(response.products.length, 2);
      assert.equal(response.metadata.serving_engine, 'runtime_discovery');
      assert.equal(response.metadata.shadow_serving_summary, undefined);
    },
  );

  await withEnv(
    {
      CATALOG_SERVING_INDEX_BASE_URL: 'https://shadow-index.invalid',
      CATALOG_SERVING_INDEX_SHADOW_READ_ENABLED: 'true',
      DISCOVERY_FEED_SKIP_SERVING_INDEX: undefined,
      DISCOVERY_FEED_DIRECT_READ_ENABLED: '1',
    },
    () => {
      assert.equal(feedInternals.canRunCatalogServingShadowRead(baseBrowseReq), false);
    },
  );
});

test('readDiscoveryFeedDirectCandidates serves US/USD and SG/SGD browse & warm-up queries sequentially with ADR-009 hygiene', async () => {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const queryWithBudget = async (sql, params, options) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push({ sql, params, options });
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight -= 1;

    if (sql.includes('FROM catalog_products p')) {
      return {
        rows: [
          makeCatalogRow({
            product_key: 'pk_sg_serum',
            title: 'Hydrating Niacinamide 10% Serum',
            currency: 'SGD',
            price: 38,
          }),
          makeCatalogRow({
            product_key: 'pk_sg_vitc',
            title: 'Brightening Vitamin C Serum',
            source_product_id: 'ext_sg_vitc',
            canonical_url: 'https://glow.example/products/vitamin-c-serum',
            currency: 'SGD',
            price: 44,
          }),
          // Mismatched currency row must be rejected by JS defense-in-depth.
          makeCatalogRow({
            product_key: 'pk_usd_leak',
            title: 'US Priced Niacinamide Serum',
            source_product_id: 'ext_usd_leak',
            canonical_url: 'https://glow.example/products/usd-serum',
            currency: 'USD',
            price: 25,
          }),
        ],
      };
    }

    return {
      rows: [
        makeSeedRow({
          external_product_id: 'ext_sg_barrier_seed',
          title: 'Ceramide Barrier Moisturizer',
          price_currency: 'SGD',
          currency: 'SGD',
          price_amount: 42,
        }),
        makeSeedRow({
          external_product_id: 'ext_sg_observed_seed',
          title: 'Gentle Daily Sunscreen SPF 50',
          canonical_url: 'https://skin.example/products/spf-50-sunscreen',
          destination_url: 'https://skin.example/products/spf-50-sunscreen',
          merchant_id: 'merch_obs_sun',
          price_currency: 'SGD',
          currency: 'SGD',
          price_amount: 35,
        }),
      ],
    };
  };

  const sgResult = await readDiscoveryFeedDirectCandidates(
    {
      queries: SG_WARMUP_QUERIES,
      market: 'SG',
      limit: 12,
      budgetMs: 1000,
    },
    { queryWithBudget, env: {} },
  );

  assert.equal(calls.length, 2);
  assert.equal(maxInFlight, 1, 'must execute catalog and seed queries sequentially');
  assert.equal(sgResult.complete, true);
  assert.equal(sgResult.degraded, false);
  assert.equal(sgResult.market, 'SG');
  assert.equal(sgResult.currency, 'SGD');
  assert.deepEqual(calls[0].params[0], ['US', 'SG'], 'SG binds served partition plus SG');
  assert.equal(calls[0].params[1], 'SGD');
  assert.deepEqual(calls[1].params[0], ['US', 'SG']);
  assert.equal(calls[1].params[1], 'SGD');
  assert.match(calls[0].sql, /serving_eligible = TRUE/);
  assert.match(calls[0].sql, /suppressed_at IS NULL/);
  assert.match(calls[1].sql, /eps\.status = 'active'/);
  assert.match(calls[1].sql, /exclude_from_recall/);
  assert.ok(calls.every((call) => call.options && call.options.timeoutMs > 0));

  assert.equal(sgResult.products.length, 4);
  assert.ok(sgResult.products.every((item) => item.currency === 'SGD'));
  assert.ok(sgResult.products.every((item) => item.merchant_id !== 'external_seed'));
  const sellerlessSeed = sgResult.products.find((item) => item.product_id === 'ext_sg_barrier_seed');
  assert.ok(sellerlessSeed);
  assert.equal(sellerlessSeed.merchant_id, undefined, 'never mints sentinel merchant_id');
  const observedSeed = sgResult.products.find((item) => item.product_id === 'ext_sg_observed_seed');
  assert.equal(observedSeed.merchant_id, 'merch_obs_sun');

  const usResult = await readDiscoveryFeedDirectCandidates(
    {
      queries: ['niacinamide serum'],
      market: 'US',
      limit: 12,
      budgetMs: 1000,
    },
    {
      env: {},
      queryWithBudget: async (sql) => {
        if (sql.includes('FROM catalog_products p')) {
          return {
            rows: [
              makeCatalogRow({
                product_key: 'pk_us_serum',
                title: 'Niacinamide 10% Serum',
                currency: 'USD',
                price: 29,
              }),
              makeCatalogRow({
                product_key: 'pk_sg_wrong',
                title: 'Singapore Niacinamide Serum',
                source_product_id: 'ext_sg_wrong',
                canonical_url: 'https://glow.example/products/sg-serum',
                currency: 'SGD',
                price: 39,
              }),
            ],
          };
        }
        return { rows: [] };
      },
    },
  );
  assert.equal(usResult.complete, true);
  assert.equal(usResult.currency, 'USD');
  assert.deepEqual(
    usResult.products.map((p) => p.product_id),
    ['pk_us_serum'],
  );
});

test('readDiscoveryFeedDirectCandidates rejects currency mismatch, ambiguous markets, and suppressed/inactive/oos rows', async () => {
  let dbCalls = 0;
  for (const badMarket of ['ZZ', 'US,SG', 'en-US']) {
    const res = await readDiscoveryFeedDirectCandidates(
      { queries: ['serum'], market: badMarket, limit: 10 },
      {
        env: {},
        queryWithBudget: async () => {
          dbCalls += 1;
          return { rows: [] };
        },
      },
    );
    assert.equal(res.products.length, 0);
    assert.equal(res.complete, false);
    assert.equal(res.recallSummary[0].failure_reason, 'buyer_market_has_no_pricing_currency');
  }
  assert.equal(dbCalls, 0);

  const filtered = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'SG', limit: 20 },
    {
      env: {},
      queryWithBudget: async (sql) => {
        if (sql.includes('FROM catalog_products p')) {
          return {
            rows: [
              makeCatalogRow({ product_key: 'pk_ok', title: 'Valid SG Serum', currency: 'SGD', price: 32 }),
              makeCatalogRow({ product_key: 'pk_suppressed', title: 'Suppressed Serum', suppressed_at: '2026-12-01T00:00:00Z' }),
              makeCatalogRow({ product_key: 'pk_inactive_sync', title: 'Offline Serum', sync_status: 'paused' }),
              makeCatalogRow({ product_key: 'pk_inactive_merchant', title: 'Closed Seller Serum', merchant_status: 'suspended' }),
              makeCatalogRow({ product_key: 'pk_not_eligible', title: 'Unindexed Serum', serving_eligible: false }),
              makeCatalogRow({ product_key: 'pk_oos', title: 'OOS Serum', availability: 'out_of_stock' }),
              makeCatalogRow({ product_key: 'pk_zero_inv', title: 'Zero Inv Serum', inventory_quantity: 0 }),
              makeCatalogRow({ product_key: 'pk_usd', title: 'USD Serum', currency: 'USD', price: 20 }),
              makeCatalogRow({ product_key: 'pk_unpriced', title: 'Zero Price Serum', price: 0 }),
              makeCatalogRow({
                product_key: 'pk_payload_unavail',
                title: 'Blocked Seed Mirror Serum',
                product_payload: { source_unavailable_v1: { status: 'source_unavailable' } },
              }),
            ],
          };
        }
        return {
          rows: [
            makeSeedRow({
              external_product_id: 'seed_ok',
              title: 'Valid Seed Serum',
              merchant_id: 'merch_obs_seed',
              price_currency: 'SGD',
              currency: 'SGD',
              price_amount: 40,
            }),
            makeSeedRow({
              external_product_id: 'seed_disagree_ccy',
              title: 'Disagreeing Currency Serum',
              price_currency: 'SGD',
              currency: 'SGD',
              seed_data: { snapshot: { price_currency: 'USD', price_amount: 40 } },
            }),
            makeSeedRow({
              external_product_id: 'seed_excluded_flag',
              title: 'Excluded Serum',
              seed_data: { suppression_flags: { exclude_from_recall: true }, snapshot: { price_currency: 'SGD' } },
            }),
            makeSeedRow({
              external_product_id: 'seed_recall_excluded',
              title: 'Recall Excluded Serum',
              seed_data: {
                derived: { recall: { suppression_flags: { exclude_from_recall: true } } },
                snapshot: { price_currency: 'SGD' },
              },
            }),
            makeSeedRow({
              external_product_id: 'seed_inactive',
              title: 'Inactive Serum',
              status: 'archived',
            }),
            makeSeedRow({
              external_product_id: 'seed_blocker',
              title: 'Blocked Serum',
              seed_data: {
                snapshot: {
                  price_currency: 'SGD',
                  transaction_readiness_blocker_v1: { status: 'source_unavailable' },
                },
              },
            }),
            makeSeedRow({
              external_product_id: 'seed_oos',
              title: 'OOS Seed Serum',
              availability: 'sold_out',
            }),
          ],
        };
      },
    },
  );

  assert.deepEqual(
    filtered.products.map((p) => p.product_id),
    ['pk_ok', 'seed_ok'],
  );
});

test('readDiscoveryFeedDirectCandidates fails safe on DB timeout, missing DB, and budget exhaustion', async () => {
  const timeoutErr = Object.assign(new Error('Query exceeded its 500ms budget'), {
    code: 'DB_BUDGET_QUERY_TIMEOUT',
  });
  const timedOut = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'SG', limit: 10, budgetMs: 500 },
    {
      env: {},
      queryWithBudget: async () => {
        throw timeoutErr;
      },
    },
  );
  assert.equal(timedOut.products.length, 0);
  assert.equal(timedOut.complete, false);
  assert.equal(timedOut.degraded, true);
  assert.equal(timedOut.recallSummary[0].failure_reason, 'timeout');
  assert.equal(timedOut.recallSummary[0].degraded, true);

  const noDbErr = Object.assign(new Error('DATABASE_URL not configured'), { code: 'NO_DATABASE' });
  const noDb = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'US', limit: 10 },
    {
      env: {},
      queryWithBudget: async () => {
        throw noDbErr;
      },
    },
  );
  assert.equal(noDb.products.length, 0);
  assert.equal(noDb.degraded, true);
  assert.equal(noDb.complete, false);
  assert.equal(noDb.recallSummary[0].failure_reason, 'missing_database');

  // Budget exhausted after query 1 skips query 2 and marks complete=false.
  let tick = 1000;
  const truncated = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'SG', limit: 10, budgetMs: 200 },
    {
      env: {},
      now: () => tick,
      queryWithBudget: async () => {
        tick += 180;
        return { rows: [makeCatalogRow({ product_key: 'pk_only_catalog', title: 'Fast Catalog Serum' })] };
      },
    },
  );
  assert.equal(truncated.products.length, 1);
  assert.equal(truncated.degraded, false);
  assert.equal(truncated.complete, false);
  assert.equal(truncated.recallSummary[1].skipped, true);
  assert.equal(truncated.recallSummary[1].truncated_by_budget, true);
});

test('discoveryFeed routes loadProductsSearchCandidates and SG fetchBuyerMarketSearchRows through direct read without HTTP env vars', async () => {
  feedInternals.resetBuyerMarketPoolCacheForTest();
  feedInternals.resetBrowsePoolCache();

  await withEnv(
    {
      DISCOVERY_FEED_DIRECT_READ_ENABLED: '1',
      DISCOVERY_PRODUCTS_SEARCH_BASE_URL: undefined,
      DISCOVERY_PRODUCTS_SEARCH_API_KEY: undefined,
      PIVOTA_BACKEND_BASE_URL: undefined,
      PIVOTA_API_BASE: undefined,
      PIVOTA_BACKEND_AGENT_API_KEY: undefined,
      PIVOTA_API_KEY: undefined,
      SHOP_GATEWAY_AGENT_API_KEY: undefined,
      PIVOTA_AGENT_API_KEY: undefined,
      AGENT_API_KEY: undefined,
    },
    async () => {
      const request = feedInternals.normalizeDiscoveryRequest({
        surface: 'browse_products',
        page: 1,
        limit: 12,
        buyer_market: 'SG',
        context: { auth_state: 'anonymous', locale: 'en-SG', recent_views: [], recent_queries: [] },
      });
      const profile = { hasInterestSignals: false };

      let directCalls = 0;
      const loadRes = await feedInternals.loadProductsSearchCandidates({
        request,
        profile,
        limit: 24,
        directReadFn: async (args) => {
          directCalls += 1;
          assert.equal(args.market, 'SG');
          assert.equal(args.servingCurrency, 'SGD');
          return {
            products: [makeCatalogRow({ product_id: 'pk_direct_1', product_key: 'pk_direct_1', currency: 'SGD', price: 36 })],
            recallSummary: [{ label: 'direct_catalog_read', direct_read: true, status: 200, returned: 1 }],
            complete: true,
            degraded: false,
          };
        },
      });
      assert.equal(directCalls, 1);
      assert.equal(loadRes.products.length, 1);
      assert.equal(loadRes.recallSummary[0].direct_read, true);

      // Degraded direct read must NOT populate buyerMarketPoolCache.
      const degradedRes = await feedInternals.fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn: async () => {
          throw new Error('HTTP fetchStepFn must not be called in direct-read mode');
        },
        directReadFn: async () => ({
          products: [],
          recallSummary: [{ label: 'direct_catalog_read', direct_read: true, status: null, returned: 0, degraded: true, failure_reason: 'timeout' }],
          complete: false,
          degraded: true,
        }),
      });
      assert.equal(degradedRes.products.length, 0);
      assert.equal(degradedRes.complete, false);
      assert.equal(degradedRes.cached, false);

      // Healthy direct read returns SGD rows without HTTP and caches for subsequent reads.
      let sgDirectCalls = 0;
      const healthyRes = await feedInternals.fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn: async () => {
          throw new Error('HTTP fetchStepFn must not be called in direct-read mode');
        },
        directReadFn: async (args) => {
          sgDirectCalls += 1;
          assert.ok(args.queries.length > 0 && args.queries.length <= 4);
          return {
            products: [
              makeCatalogRow({ product_key: 'pk_sg_1', currency: 'SGD', price: 38 }),
              makeCatalogRow({ product_key: 'pk_usd_drop', source_product_id: 'ext_usd_drop', canonical_url: 'https://glow.example/u', currency: 'USD', price: 20 }),
            ],
            recallSummary: [{ label: 'direct_catalog_read', direct_read: true, status: 200, returned: 2 }],
            complete: true,
            degraded: false,
          };
        },
      });
      assert.equal(sgDirectCalls, 1);
      assert.equal(healthyRes.products.length, 1);
      assert.equal(healthyRes.products[0].currency, 'SGD');
      assert.equal(healthyRes.cached, false);
      assert.equal(healthyRes.complete, true);

      const cachedRes = await feedInternals.fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        directReadFn: async () => {
          throw new Error('should hit buyer-market pool cache');
        },
      });
      assert.equal(cachedRes.cached, true);
      assert.equal(cachedRes.products.length, 1);
    },
  );

  // Default-off check: with flag unset, fetchBuyerMarketSearchRows never calls directReadFn.
  feedInternals.resetBuyerMarketPoolCacheForTest();
  await withEnv(
    {
      DISCOVERY_FEED_DIRECT_READ_ENABLED: undefined,
      DISCOVERY_PRODUCTS_SEARCH_BASE_URL: undefined,
      DISCOVERY_PRODUCTS_SEARCH_API_KEY: undefined,
    },
    async () => {
      const request = feedInternals.normalizeDiscoveryRequest({
        surface: 'browse_products',
        page: 1,
        limit: 12,
        buyer_market: 'SG',
        context: { auth_state: 'anonymous', locale: 'en-SG', recent_views: [], recent_queries: [] },
      });
      const res = await feedInternals.fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        directReadFn: async () => {
          throw new Error('directReadFn must not run when flag is off');
        },
      });
      assert.equal(res.skipped, 'products_search_base_url_unset');
    },
  );
});

test('audit_gateway_env_settings classifies synthetic repo accurately, ignores .env secrets, and is deterministic', () => {
  const tmp = makeTempDir('gw-env-audit-');
  try {
    writeFile(tmp, '.env', 'REAL_SECRET_KEY=SECRET_DO_NOT_LEAK_12345\n');
    writeFile(tmp, '.env.example', 'LIVE_SETTING=placeholder\nDEAD_SETTING=placeholder\nOPT_FLAG=0\nTEST_ONLY_FLAG=1\n');
    writeFile(tmp, 'render.yaml', 'services:\n  - name: gw\n    envVars:\n      - key: RENDER_UNREAD_FLAG\n        value: fake\n');
    writeFile(tmp, 'Dockerfile', 'ENV DOCKER_USED_PORT=3000\nENV DOCKER_DEAD_VAR=foo\n');
    writeFile(
      tmp,
      '.github/workflows/ci.yml',
      'jobs:\n  test:\n    env:\n      CI_CONSUMED_VAR: bar\n      CI_DEAD_VAR: baz\n    steps:\n      - run: echo "${CI_CONSUMED_VAR}"\n',
    );
    writeFile(tmp, 'docs/flags.md', 'Set `DOC_READ_ENABLED=1` or `DOC_DEAD_ENABLED=1`.');
    writeFile(
      tmp,
      'src/app.js',
      [
        "const FLAG = 'OPT_FLAG';",
        'module.exports = (env = process.env) => ({',
        '  live: process.env.LIVE_SETTING,',
        '  port: process.env.DOCKER_USED_PORT,',
        '  opt: env?.[FLAG],',
        "  doc: env.DOC_READ_ENABLED,",
        '});',
      ].join('\n'),
    );
    writeFile(tmp, 'tests/flag.test.js', 'const v = process.env.TEST_ONLY_FLAG;\n');

    const report1 = auditGatewayEnvSettings(tmp);
    const report2 = auditGatewayEnvSettings(tmp);
    const json1 = JSON.stringify(report1);
    const json2 = JSON.stringify(report2);
    const md = formatMarkdownReport(report1);

    assert.equal(json1, json2);
    assert.equal(report1.schema_version, SCHEMA_VERSION);
    assert.equal(report1.secret_free, true);
    assert.equal(json1.includes('SECRET_DO_NOT_LEAK_12345'), false);
    assert.equal(md.includes('SECRET_DO_NOT_LEAK_12345'), false);
    assert.equal(json1.includes('REAL_SECRET_KEY'), false);

    assert.deepEqual(
      report1.classified.read_by_runtime.map((e) => e.name),
      ['DOCKER_USED_PORT', 'DOC_READ_ENABLED', 'LIVE_SETTING', 'OPT_FLAG'],
    );
    assert.deepEqual(
      report1.classified.test_or_ci_only.map((e) => e.name),
      ['CI_CONSUMED_VAR', 'TEST_ONLY_FLAG'],
    );
    assert.deepEqual(
      report1.classified.unread_by_runtime.map((e) => e.name),
      ['CI_DEAD_VAR', 'DEAD_SETTING', 'DOCKER_DEAD_VAR', 'DOC_DEAD_ENABLED', 'RENDER_UNREAD_FLAG'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audit_gateway_env_settings runs deterministically on the real gateway repository', () => {
  const r1 = auditGatewayEnvSettings(REPO_ROOT);
  const r2 = auditGatewayEnvSettings(REPO_ROOT);

  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
  assert.equal(r1.schema_version, SCHEMA_VERSION);
  assert.equal(r1.secret_free, true);
  assert.ok(r1.summary.total_declared > 100);
  assert.ok(r1.summary.read_by_runtime_count > 100);
  assert.equal(
    r1.summary.read_by_runtime_count +
      r1.summary.test_or_ci_only_count +
      r1.summary.unread_by_runtime_count,
    r1.summary.total_declared,
  );

  const runtimeNames = new Set(r1.classified.read_by_runtime.map((e) => e.name));
  assert.equal(runtimeNames.has('DISCOVERY_FEED_DIRECT_READ_ENABLED'), true);
  assert.equal(runtimeNames.has('DISCOVERY_FEED_SKIP_SERVING_INDEX'), true);
  assert.equal(runtimeNames.has('DISCOVERY_FEED_DIRECT_READ_BUDGET_MS'), true);
});

test('direct read never serves a $5 sibling price on a sold-out $199 variant (#2917)', async () => {
  const soldOutPinnedSeed = makeSeedRow({
    id: 'seed_soldout_199',
    external_product_id: 'ext_serum_199',
    title: 'Concentrated Barrier Serum',
    canonical_url: 'https://skin.example/products/barrier-serum?variant=199001',
    destination_url: 'https://skin.example/products/barrier-serum?variant=199001',
    price_amount: 5,
    price: 5,
    price_currency: 'SGD',
    currency: 'SGD',
    availability: 'in_stock',
    seed_data: {
      brand: 'Skin Lab',
      category: 'Serum',
      variants: [
        { variant_id: '199001', title: '100ml Full Size', price_amount: 199, price_currency: 'SGD', available: false },
        { variant_id: '5001', title: '2ml Sample', price_amount: 5, price_currency: 'SGD', available: true },
      ],
    },
  });

  const titleNamedSoldOutSeed = makeSeedRow({
    id: 'seed_title_199',
    external_product_id: 'ext_serum_title_199',
    title: 'Concentrated Barrier Serum - 100ml Full Size',
    canonical_url: 'https://skin.example/products/barrier-serum-pro',
    destination_url: 'https://skin.example/products/barrier-serum-pro',
    price_amount: 5,
    price: 5,
    price_currency: 'SGD',
    currency: 'SGD',
    availability: 'in_stock',
    seed_data: {
      brand: 'Skin Lab',
      category: 'Serum',
      variants: [
        { variant_id: '199002', title: '100ml Full Size', price_amount: 199, price_currency: 'SGD', available: false },
        { variant_id: '5002', title: '2ml Sample', price_amount: 5, price_currency: 'SGD', available: true },
      ],
    },
  });

  const mismatchedCatalogSku = makeCatalogRow({
    product_key: 'pk_mismatch_199',
    title: 'Hydrating Niacinamide Serum',
    canonical_url: 'https://glow.example/products/niacinamide-serum?variant=199003',
    source_variant_id: '5003',
    price: 5,
    availability: 'in_stock',
  });

  const res = await readDiscoveryFeedDirectCandidates(
    { queries: ['barrier serum', 'niacinamide serum'], market: 'SG', servingCurrency: 'SGD', limit: 10 },
    {
      queryWithBudget: async (sql) => {
        if (sql.includes('FROM catalog_products p')) return { rows: [mismatchedCatalogSku] };
        if (sql.includes('FROM external_product_seeds eps')) return { rows: [soldOutPinnedSeed, titleNamedSoldOutSeed] };
        return { rows: [] };
      },
    },
  );
  assert.deepEqual(res.products, []);
});

test('Wave 5-6 recheck regressions: attached_variant_id, stock aliases/duplicates, nested currency, freshness, sanitized errors, and auditor containment (#2917)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { priceStanding } = require('../src/services/searchOldPrice');
  const { auditGatewayEnvSettings, _internals: auditInternals } = require('../scripts/audit_gateway_env_settings.cjs');
  const { _internals: directInternals } = require('../src/services/discoveryFeedDirectRead');

  // 1. SQL projects eps.attached_variant_id, eps.tool, and o.price_checked_at, and enforces o.merchant_id = p.merchant_id.
  const querySpec = directInternals.extractQuerySpec(['serum']);
  const catSql = directInternals.buildCatalogDirectQuery({
    querySpec,
    markets: ['US'],
    currency: 'USD',
    brandScope: [],
    categoryScope: [],
    candidateLimit: 40,
  }).sql;
  const seedSql = directInternals.buildSeedsDirectQuery({
    querySpec,
    markets: ['US'],
    currency: 'USD',
    brandScope: [],
    categoryScope: [],
    candidateLimit: 40,
  }).sql;
  assert.ok(catSql.includes('o.merchant_id = p.merchant_id'));
  assert.ok(catSql.includes('o.price_checked_at'));
  assert.ok(seedSql.includes('eps.attached_variant_id'));
  assert.ok(seedSql.includes('eps.tool'));

  // 2. Variant alias (availableForSale: false), duplicate stock conflict, nested SGD currency, test seller, and other tool are rejected.
  const baseFull = { variant_id: '199001', title: '100ml', price_amount: 199, price_currency: 'USD', available: false };
  const baseSample = { variant_id: '5001', title: '2ml', price_amount: 5, price_currency: 'USD', available: true };
  const badSeeds = [
    makeSeedRow({
      id: 's_attached', external_product_id: 's_attached', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/attached', destination_url: 'https://skin.example/products/attached',
      attached_variant_id: '199001', price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [baseFull, baseSample] },
    }),
    makeSeedRow({
      id: 's_alias', external_product_id: 's_alias', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/alias?variant=199001', destination_url: 'https://skin.example/products/alias?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...baseFull, available: undefined, availableForSale: false }, baseSample] },
    }),
    makeSeedRow({
      id: 's_dup', external_product_id: 's_dup', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/dup?variant=199001', destination_url: 'https://skin.example/products/dup?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...baseFull, available: true }, baseFull] },
    }),
    makeSeedRow({
      id: 's_ccy', external_product_id: 's_ccy', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/ccy?variant=199001', destination_url: 'https://skin.example/products/ccy?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ variant_id: '199001', price: { amount: '11', currencyCode: 'SGD' }, available: true }, baseSample] },
    }),
    makeSeedRow({
      id: 's_test_merch', external_product_id: 's_test_merch', title: 'Barrier Serum',
      price_amount: 25, price_currency: 'USD', currency: 'USD',
      seed_data: { merchant_id: 'merch_test_ownist_001' },
    }),
    makeSeedRow({
      id: 's_other_tool', external_product_id: 's_other_tool', title: 'Barrier Serum',
      price_amount: 25, price_currency: 'USD', currency: 'USD', tool: 'another_tool',
    }),
  ];
  const freshCatalog = makeCatalogRow({
    product_key: 'pk_fresh_good',
    title: 'Barrier Serum Fresh',
    currency: 'USD',
    price: 29,
    price_checked_at: new Date(Date.now() - 1000).toISOString(),
  });
  const goodRes = await readDiscoveryFeedDirectCandidates(
    { queries: ['barrier serum'], market: 'US', limit: 10 },
    {
      queryWithBudget: async (sql) => ({
        rows: sql.includes('FROM catalog_products p') ? [freshCatalog] : badSeeds,
      }),
    },
  );
  assert.deepEqual(goodRes.products.map((p) => p.product_id), ['pk_fresh_good']);
  assert.equal(priceStanding(goodRes.products[0]), 'fresh');

  // 3. Conflicting market vs servingCurrency fails closed, and DB failure error string is sanitized.
  const conflictRes = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'SG', servingCurrency: 'USD' },
    { queryWithBudget: async () => ({ rows: [freshCatalog] }) },
  );
  assert.equal(conflictRes.products.length, 0);

  const errRes = await readDiscoveryFeedDirectCandidates(
    { queries: ['serum'], market: 'US' },
    { queryWithBudget: async () => { throw new Error('SECRET_INTERNAL_DB_HOST_SENTINEL'); } },
  );
  assert.equal(JSON.stringify(errRes).includes('SECRET_INTERNAL_DB_HOST_SENTINEL'), false);
  assert.equal(errRes.recallSummary[0].error, 'query_error');

  // 4. Env auditor ignores out-of-root symlinks, detects env?.FOO, and parses --set-env-vars=FIRST=...
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-audit-test-'));
  try {
    const repoDir = path.join(tmpBase, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpBase, '.env'), 'OUTSIDE_SECRET_VAR=leak\n');
    fs.symlinkSync('../.env', path.join(repoDir, '.env.example'));
    fs.writeFileSync(path.join(repoDir, '.env.sample'), 'SHOPIFY_CATALOG_BREAKER_FAILURES=1\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'a.js'), 'const v = env?.SHOPIFY_CATALOG_BREAKER_FAILURES;\n');
    const report = auditGatewayEnvSettings(repoDir);
    assert.equal(JSON.stringify(report).includes('OUTSIDE_SECRET_VAR'), false);
    assert.ok(report.classified.read_by_runtime.some((i) => i.name === 'SHOPIFY_CATALOG_BREAKER_FAILURES'));
    const yamlParsed = auditInternals.extractDeclaredAndReadFromYaml('run: gcloud --set-env-vars=FIRST_SETTING=a,SECOND_SETTING=b');
    assert.equal(yamlParsed.declared.has('FIRST_SETTING'), true);
    assert.equal(yamlParsed.declared.has('SECOND_SETTING'), true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  // 5. Denials-first stock/money/URL/nested-availability checks + catalog_skus schema fallback.
  const activeFull = { variant_id: '199001', title: '100ml', price_amount: 199, price_currency: 'USD', available: true };
  const extraBadSeeds = [
    makeSeedRow({
      id: 's_nested_avail_obj', external_product_id: 's_nested_avail_obj', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/na?variant=199001', destination_url: 'https://skin.example/products/na?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...activeFull, availability: { available: false } }] },
    }),
    makeSeedRow({
      id: 's_inv_obj_zero', external_product_id: 's_inv_obj_zero', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/iz?variant=199001', destination_url: 'https://skin.example/products/iz?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...activeFull, inventory: { quantityAvailable: 0 } }] },
    }),
    makeSeedRow({
      id: 's_ccy_contradict', external_product_id: 's_ccy_contradict', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/cc?variant=199001', destination_url: 'https://skin.example/products/cc?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...activeFull, currencyCode: 'SGD' }] },
    }),
    makeSeedRow({
      id: 's_mixed_amt_ccy', external_product_id: 's_mixed_amt_ccy', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/mc?variant=199001', destination_url: 'https://skin.example/products/mc?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...activeFull, price: { amount: '11', currencyCode: 'SGD' } }] },
    }),
    makeSeedRow({
      id: 's_mixed_false', external_product_id: 's_mixed_false', title: 'Barrier Serum',
      canonical_url: 'https://skin.example/products/mf?variant=199001', destination_url: 'https://skin.example/products/mf?variant=199001',
      price_amount: 5, price_currency: 'USD', currency: 'USD',
      seed_data: { variants: [{ ...activeFull, availability: 'out_of_stock' }] },
    }),
  ];
  let threwMissingSkus = false;
  const fallbackRes = await readDiscoveryFeedDirectCandidates(
    { queries: ['barrier serum'], market: 'US', limit: 10 },
    {
      queryWithBudget: async (sql) => {
        if (sql.includes('LEFT JOIN catalog_skus')) {
          threwMissingSkus = true;
          const err = new Error('relation "catalog_skus" does not exist');
          err.code = '42P01';
          throw err;
        }
        return { rows: sql.includes('FROM catalog_products p') ? [freshCatalog] : extraBadSeeds };
      },
    },
  );
  assert.equal(threwMissingSkus, true);
  assert.equal(fallbackRes.complete, true);
  assert.deepEqual(fallbackRes.products.map((p) => p.product_id), ['pk_fresh_good']);

  // 6. Fallback pivota_canonical_url ?variant= pin is enforced in both SQL and JS normalization.
  const catSqlEffective = directInternals.buildCatalogDirectQuery({
    querySpec,
    markets: ['US'],
    currency: 'USD',
    brandScope: [],
    categoryScope: [],
    candidateLimit: 40,
  }).sql;
  assert.ok(catSqlEffective.includes('p.pivota_canonical_url'));
  const mismatchedFallbackCat = makeCatalogRow({
    product_key: 'pk_pivota_fallback_mismatch',
    title: 'Barrier Serum Fallback',
    canonical_url: null,
    pivota_canonical_url: 'https://skin.example/products/serum?variant=199001',
    source_variant_id: '5001',
    price: 5,
    currency: 'USD',
    availability: 'in_stock',
  });
  const fbOut = await readDiscoveryFeedDirectCandidates(
    { queries: ['barrier serum'], market: 'US', limit: 10 },
    { queryWithBudget: async (sql) => ({ rows: sql.includes('FROM catalog_products p') ? [mismatchedFallbackCat] : [] }) },
  );
  assert.deepEqual(fbOut.products, []);

  // Unselected non-empty canonical_url also respects a variant pin on pivota_canonical_url.
  const unselectedCanonFallbackCat = makeCatalogRow({
    product_key: 'pk_unselected_canon_pivota_pin',
    title: 'Barrier Serum Unselected',
    canonical_url: 'https://skin.example/products/serum',
    pivota_canonical_url: 'https://skin.example/products/serum?variant=199001',
    source_variant_id: '5001',
    price: 5,
    currency: 'USD',
    availability: 'in_stock',
  });
  const fbUnselectedOut = await readDiscoveryFeedDirectCandidates(
    { queries: ['barrier serum'], market: 'US', limit: 10 },
    { queryWithBudget: async (sql) => ({ rows: sql.includes('FROM catalog_products p') ? [unselectedCanonFallbackCat] : [] }) },
  );
  assert.deepEqual(fbUnselectedOut.products, []);

  // 7. Browse pool cache separates categories in both modes (0 and 1) and keeps mid-read mode changes in the original reader pool.
  const feedInternals = require('../src/services/discoveryFeed')._internals;
  const prevDirectEnv = process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED;
  try {
    const mkBrowse = (cat) =>
      feedInternals.normalizeDiscoveryRequest({
        surface: 'browse_products',
        page: 1,
        limit: 1,
        buyer_market: 'SG',
        scope: { categories: [cat] },
        context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
      });
    for (const mode of ['0', '1']) {
      process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED = mode;
      const reqA = mkBrowse('serum');
      const reqB = mkBrowse('cleanser');
      assert.notEqual(
        feedInternals.buildDiscoveryContextCacheKey(reqA),
        feedInternals.buildDiscoveryContextCacheKey(reqB),
      );
    }
    const midFlipReq = mkBrowse('skincare_midflip_unique');
    let directReads = 0;
    const directReadFn = async () => {
      directReads += 1;
      process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED = '0';
      return { complete: true, products: [{ product_id: 'sg_mid', merchant_id: 'm', currency: 'SGD' }] };
    };
    const runLookup = () => feedInternals.loadProductsSearchCandidates({ request: midFlipReq, profile: {}, limit: 24, directReadFn });
    process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED = '1';
    assert.equal((await runLookup()).products.length, 1);
    const httpPool = await runLookup();
    assert.equal(httpPool.products.length, 0);
    process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED = '1';
    assert.equal((await runLookup()).recallSummary[0].cache_hit, true);
    assert.equal(directReads, 1);
  } finally {
    if (prevDirectEnv === undefined) delete process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED;
    else process.env.DISCOVERY_FEED_DIRECT_READ_ENABLED = prevDirectEnv;
  }
});

require('./_support/catalogVariantPinCases.cjs')((row) => readDiscoveryFeedDirectCandidates(
  { queries: ['barrier serum'], market: 'US', limit: 10 },
  { queryWithBudget: async (sql) => ({ rows: sql.includes('FROM catalog_products p') ? [makeCatalogRow(row)] : [] }) },
));
