'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PRICE_READ_AT } = require('../src/services/searchOldPrice');
const logger = require('../src/logger');
const discoveryFeed = require('../src/services/discoveryFeed');

const {
  getDiscoveryBootWarmupMode,
  getDiscoveryOldPriceWithholdMode,
  getBuyerMarketWarmMarkets,
  warmBuyerMarketPools,
  _internals: {
    discoveryPriceStanding,
    isBuyerMarketPoolRow,
    filterBuyerMarketPoolRows,
    fetchBuyerMarketSearchRows,
    applyBuyerMarketFallback,
    buildDiscoveryFeedOnce,
    resetBuyerMarketPoolCacheForTest,
    resetDiscoveryPriceCheckedAtColumnMissingForTest,
  },
} = discoveryFeed;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-28T04:00:00.000Z');
const FRESH_ISO = new Date(NOW_MS - 2 * DAY_MS).toISOString();
const BOUNDARY_FRESH_ISO = new Date(NOW_MS - 7 * DAY_MS).toISOString();
const OLD_ISO = new Date(NOW_MS - 7 * DAY_MS - 1000).toISOString();

const ENV_KEYS = [
  'DISCOVERY_FEED_OLD_PRICE_WITHHOLD',
  'DISCOVERY_FEED_BOOT_WARMUP_MODE',
  'DISCOVERY_BUYER_MARKET_WARM_MARKETS',
  'DISCOVERY_PRODUCTS_SEARCH_BASE_URL',
  'DISCOVERY_PRODUCTS_SEARCH_API_KEY',
  'DISCOVERY_COLD_START_QUERY_BASKET',
  'DATABASE_URL',
  'PIVOTA_ENV',
];

function withEnv(overrides, fn) {
  const prev = {};
  for (const key of ENV_KEYS) prev[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    resetBuyerMarketPoolCacheForTest();
    resetDiscoveryPriceCheckedAtColumnMissingForTest();
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function captureLoggerInfo(fn) {
  const entries = [];
  const origInfo = logger.info;
  logger.info = (fields, msg) => {
    entries.push({ fields, msg });
  };
  const restore = () => {
    logger.info = origInfo;
  };
  try {
    const out = fn(entries);
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeSgdProduct(id, extra = {}) {
  return {
    merchant_id: 'external_seed',
    product_id: id,
    id,
    title: `Serum ${id}`,
    brand: 'Alpha',
    category: 'skincare',
    currency: 'SGD',
    price: 32,
    in_stock: true,
    ...extra,
  };
}

function makeCanonicalRow(index, overrides = {}) {
  return {
    content_key: `ck_${index}`,
    pivota_signature_id: `sig_${String(index).padStart(32, '0')}`,
    first_party_merchant_id: null,
    first_party_platform: null,
    first_party_source_product_id: null,
    first_party_product_key: null,
    external_product_id: `ext_${index}`,
    external_product_key: `external_seed:ext_${index}`,
    external_brand: 'Alpha',
    external_canonical_url: `https://alpha.example.com/p/${index}`,
    external_seed_id: `eps_${index}`,
    external_destination_url: `https://alpha.example.com/buy/${index}`,
    brand: 'Alpha',
    title: `Canonical Serum ${index}`,
    description: 'Hydrating serum',
    image_url: `https://example.com/${index}.jpg`,
    image_urls: [`https://example.com/${index}.jpg`],
    currency: 'SGD',
    price_min: 30,
    price_max: 30,
    offer_count: 1,
    offers: [{ offer_id: `off_${index}`, merchant_id: 'external_seed', currency: 'SGD', price: 30 }],
    category_path: ['Beauty', 'Skincare'],
    ...overrides,
  };
}

test('getDiscoveryOldPriceWithholdMode validates values and honors partner sandbox', () => {
  assert.equal(getDiscoveryOldPriceWithholdMode({}), 'off');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: '' }), 'off');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: 'unknown' }), 'off');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: '1' }), 'off');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: 'true' }), 'off');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: ' shadow ' }), 'shadow');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: 'ON' }), 'on');
  assert.equal(getDiscoveryOldPriceWithholdMode({ DISCOVERY_FEED_OLD_PRICE_WITHHOLD: 'on', PIVOTA_ENV: 'sandbox' }), 'off');
});

test('discoveryPriceStanding mirrors searchOldPrice 7-day / live rules and treats unasked as undated', () => {
  assert.equal(discoveryPriceStanding(makeSgdProduct('live', { price_source: 'merchant_live' }), NOW_MS), 'answered');
  assert.equal(discoveryPriceStanding(makeSgdProduct('cache', { price_source: 'merchant_cache' }), NOW_MS), 'answered');
  assert.equal(discoveryPriceStanding(makeSgdProduct('fresh_checked', { price_checked_at: FRESH_ISO }), NOW_MS), 'fresh');
  assert.equal(discoveryPriceStanding(makeSgdProduct('fresh_boundary', { price_as_of: BOUNDARY_FRESH_ISO }), NOW_MS), 'fresh');
  assert.equal(
    discoveryPriceStanding(makeSgdProduct('fresh_seed', { seed_data: { snapshot: { extracted_at: FRESH_ISO } } }), NOW_MS),
    'fresh',
  );
  assert.equal(discoveryPriceStanding(makeSgdProduct('old_checked', { price_checked_at: OLD_ISO }), NOW_MS), 'old');
  assert.equal(discoveryPriceStanding(makeSgdProduct('old_as_of', { price_as_of: OLD_ISO }), NOW_MS), 'old');
  assert.equal(discoveryPriceStanding(makeSgdProduct('undated_plain'), NOW_MS), 'undated');
  assert.equal(discoveryPriceStanding(makeSgdProduct('undated_live_token', { price_source: 'live' }), NOW_MS), 'undated');
  assert.equal(discoveryPriceStanding(makeSgdProduct('sym_null', { [PRICE_READ_AT]: null }), NOW_MS), 'undated');
  assert.equal(discoveryPriceStanding(makeSgdProduct('sym_fresh', { [PRICE_READ_AT]: FRESH_ISO }), NOW_MS), 'fresh');
  assert.equal(discoveryPriceStanding(makeSgdProduct('sym_old', { [PRICE_READ_AT]: OLD_ISO }), NOW_MS), 'old');
  assert.equal(discoveryPriceStanding(makeSgdProduct('unpriced', { price: null }), NOW_MS), 'unpriced');
});

test('isBuyerMarketPoolRow and filterBuyerMarketPoolRows handle off, shadow, and on cleanly', () => {
  const rows = [
    makeSgdProduct('live', { price_source: 'merchant_live' }),
    makeSgdProduct('cache', { price_source: 'merchant_cache' }),
    makeSgdProduct('fresh', { price_checked_at: FRESH_ISO }),
    makeSgdProduct('old', { price_checked_at: OLD_ISO }),
    makeSgdProduct('undated'),
  ];

  // off: unchanged behavior and zero telemetry logs
  captureLoggerInfo((entries) => {
    const out = filterBuyerMarketPoolRows(rows, 'SGD', { oldPriceMode: 'off', nowMs: NOW_MS });
    assert.deepEqual(out.map((r) => r.product_id), ['live', 'cache', 'fresh', 'old', 'undated']);
    assert.equal(entries.filter((e) => e.msg === 'discovery_feed_old_price').length, 0);
    assert.equal(isBuyerMarketPoolRow(rows[3], 'SGD', { oldPriceMode: 'off', nowMs: NOW_MS }), true);
    assert.equal(isBuyerMarketPoolRow(rows[4], 'SGD', { oldPriceMode: 'off', nowMs: NOW_MS }), true);
  });

  // shadow: unchanged rows, logs counts only (no prices, titles, ids, or urls)
  captureLoggerInfo((entries) => {
    const out = filterBuyerMarketPoolRows(rows, 'SGD', { oldPriceMode: 'shadow', nowMs: NOW_MS, market: 'SG' });
    assert.deepEqual(out.map((r) => r.product_id), ['live', 'cache', 'fresh', 'old', 'undated']);
    const telemetry = entries.filter((e) => e.msg === 'discovery_feed_old_price');
    assert.equal(telemetry.length, 1);
    assert.deepEqual(telemetry[0].fields, {
      mode: 'shadow',
      lane: 'buyer_market_pool',
      market: 'SG',
      rows: 5,
      answered: 2,
      fresh: 1,
      old: 1,
      undated: 1,
      unpriced: 0,
      lose_price: 2,
    });
    assert.equal('price' in telemetry[0].fields, false);
    assert.equal('product_id' in telemetry[0].fields, false);
  });

  // on: leaves out old and undated rows; keeps live, cache, and fresh rows
  captureLoggerInfo((entries) => {
    const out = filterBuyerMarketPoolRows(rows, 'SGD', { oldPriceMode: 'on', nowMs: NOW_MS, market: 'SG' });
    assert.deepEqual(out.map((r) => r.product_id), ['live', 'cache', 'fresh']);
    assert.equal(isBuyerMarketPoolRow(rows[0], 'SGD', { oldPriceMode: 'on', nowMs: NOW_MS }), true);
    assert.equal(isBuyerMarketPoolRow(rows[2], 'SGD', { oldPriceMode: 'on', nowMs: NOW_MS }), true);
    assert.equal(isBuyerMarketPoolRow(rows[3], 'SGD', { oldPriceMode: 'on', nowMs: NOW_MS }), false);
    assert.equal(isBuyerMarketPoolRow(rows[4], 'SGD', { oldPriceMode: 'on', nowMs: NOW_MS }), false);
    const telemetry = entries.filter((e) => e.msg === 'discovery_feed_old_price');
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].fields.lose_price, 2);
  });
});

test('fetchBuyerMarketSearchRows applies withhold mode on fetch and cache hits without mutating cached rows', async () => {
  await withEnv(
    {
      DISCOVERY_PRODUCTS_SEARCH_BASE_URL: 'http://catalog.test',
      DISCOVERY_PRODUCTS_SEARCH_API_KEY: 'test-key',
      DISCOVERY_COLD_START_QUERY_BASKET: 'serum',
      DISCOVERY_FEED_OLD_PRICE_WITHHOLD: 'off',
    },
    async () => {
      const request = { surface: 'browse_products', query: { text: 'serum' } };
      const sampleProducts = [
        makeSgdProduct('live', { price_source: 'merchant_live' }),
        makeSgdProduct('fresh', { price_checked_at: FRESH_ISO }),
        makeSgdProduct('old', { price_checked_at: OLD_ISO }),
        makeSgdProduct('undated'),
      ];
      let fetchCount = 0;
      const fetchStepFn = async () => {
        fetchCount += 1;
        return { success: true, products: sampleProducts, summary: { provider: 'products_search', returned: 4 } };
      };

      // Populate cache under off
      const offRes = await fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn,
        now: () => NOW_MS,
      });
      assert.equal(fetchCount, 1);
      assert.equal(offRes.products.length, 4);

      // Flip to shadow: cache hit returns all 4 and logs counts
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'shadow';
      await captureLoggerInfo(async (entries) => {
        const shadowRes = await fetchBuyerMarketSearchRows({
          request,
          market: 'SG',
          servingCurrency: 'SGD',
          fetchStepFn,
          now: () => NOW_MS + 1000,
        });
        assert.equal(fetchCount, 1);
        assert.equal(shadowRes.cached, true);
        assert.equal(shadowRes.products.length, 4);
        const logEntry = entries.find((e) => e.msg === 'discovery_feed_old_price');
        assert.ok(logEntry);
        assert.equal(logEntry.fields.lane, 'buyer_market_pool_cache');
        assert.equal(logEntry.fields.lose_price, 2);
      });

      // Flip to on: cache hit drops old/undated without mutating the cached array
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'on';
      const onRes = await fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn,
        now: () => NOW_MS + 2000,
      });
      assert.equal(fetchCount, 1);
      assert.equal(onRes.cached, true);
      assert.deepEqual(onRes.products.map((p) => p.product_id), ['live', 'fresh']);

      // Flip back to off: original cached array is still intact
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'off';
      const offAgain = await fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn,
        now: () => NOW_MS + 3000,
      });
      assert.equal(offAgain.products.length, 4);

      // Fresh fetch under on with only stale/undated rows yields an empty pool
      resetBuyerMarketPoolCacheForTest();
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'on';
      const emptyOn = await fetchBuyerMarketSearchRows({
        request,
        market: 'SG',
        servingCurrency: 'SGD',
        fetchStepFn: async () => ({
          success: true,
          products: [makeSgdProduct('old', { price_checked_at: OLD_ISO }), makeSgdProduct('undated')],
          summary: { provider: 'products_search', returned: 2 },
        }),
        now: () => NOW_MS,
      });
      assert.equal(emptyOn.products.length, 0);
    },
  );
});

test('canonical SQL readers gate price_checked_at by mode and fall back on missing column (42703)', async () => {
  await withEnv({ DATABASE_URL: 'postgres://test.local/db' }, async () => {
    const dbPath = require.resolve('../src/db');
    const feedPath = require.resolve('../src/services/discoveryFeed');
    const prevDbCache = require.cache[dbPath];
    const prevFeedCache = require.cache[feedPath];
    const calls = [];
    let simulateMissing = false;
    require.cache[dbPath] = {
      id: dbPath,
      filename: dbPath,
      loaded: true,
      exports: {
        query: async (sql) => {
          const text = String(sql);
          calls.push(text);
          if (simulateMissing && text.includes('price_checked_at')) {
            const err = new Error('column co.price_checked_at does not exist');
            err.code = '42703';
            throw err;
          }
          return {
            rows: [makeCanonicalRow(1, { ...(text.includes('price_checked_at') ? { price_checked_at: new Date(OLD_ISO) } : {}) })],
          };
        },
      },
    };
    delete require.cache[feedPath];
    const isolated = require(feedPath)._internals;

    try {
      // off: byte-identical SQL with no price_checked_at
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'off';
      const offRows = await isolated.fetchCanonicalSigBrowseCandidates({ limit: 24, marketScope: { market: 'SG', currency: 'SGD' } });
      assert.equal(calls[0].includes('price_checked_at'), false);
      assert.equal(offRows.length, 1);
      assert.equal(offRows[0][PRICE_READ_AT], undefined);

      // shadow: selects price_checked_at via PRICE_READ_AT symbol, does not filter in WHERE
      calls.length = 0;
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'shadow';
      const shadowRows = await isolated.fetchCanonicalSigBrowseCandidates({ limit: 24, marketScope: { market: 'SG', currency: 'SGD' } });
      assert.equal(calls[0].includes('co.price_checked_at'), true);
      assert.equal(calls[0].includes("INTERVAL '7 days'"), false);
      assert.equal(shadowRows[0][PRICE_READ_AT], OLD_ISO);
      assert.equal(Object.prototype.hasOwnProperty.call(shadowRows[0], 'price_checked_at'), false);
      assert.equal(JSON.stringify(shadowRows[0]).includes('price_checked_at'), false);

      // on: selects price_checked_at AND filters both EXISTS and own_offers lateral
      calls.length = 0;
      process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'on';
      await isolated.fetchBrandScopedCanonicalCandidates({
        brandAliases: ['alpha'],
        strictPublicSource: true,
        marketScope: { market: 'SG', currency: 'SGD' },
      });
      const freshMatches = calls[0].match(/co\.price_checked_at >= NOW\(\) - INTERVAL '7 days'/g) || [];
      assert.equal(freshMatches.length, 2);

      // 42703 missing column: retries cleanly once without price_checked_at and caches absence
      calls.length = 0;
      simulateMissing = true;
      const fallbackRows = await isolated.fetchCanonicalSigBrowseCandidates({ limit: 24, marketScope: { market: 'SG', currency: 'SGD' } });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].includes('price_checked_at'), true);
      assert.equal(calls[1].includes('price_checked_at'), false);
      assert.equal(fallbackRows.length, 1);
      assert.equal(fallbackRows[0][PRICE_READ_AT], undefined);

      // Next call skips price_checked_at immediately
      calls.length = 0;
      await isolated.fetchCanonicalSigBrowseCandidates({ limit: 24, marketScope: { market: 'SG', currency: 'SGD' } });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].includes('price_checked_at'), false);
    } finally {
      isolated.resetDiscoveryPriceCheckedAtColumnMissingForTest();
      if (prevDbCache) require.cache[dbPath] = prevDbCache;
      else delete require.cache[dbPath];
      if (prevFeedCache) require.cache[feedPath] = prevFeedCache;
      else delete require.cache[feedPath];
    }
  });
});

test('buildDiscoveryFeedOnce filters stale/undated items in on mode, preserves them in shadow/off', async () => {
  await withEnv({ DATABASE_URL: undefined }, async () => {
    const candidates = [
      makeSgdProduct('live', { price_source: 'merchant_live' }),
      makeSgdProduct('fresh', { price_checked_at: FRESH_ISO }),
      makeSgdProduct('old', { price_checked_at: OLD_ISO }),
      makeSgdProduct('undated'),
    ];
    const payload = {
      surface: 'browse_products',
      page: 1,
      limit: 24,
      buyer_market: 'SG',
      context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
    };

    process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'off';
    const offRes = await buildDiscoveryFeedOnce(payload, { candidateProducts: candidates, nowMs: NOW_MS });
    assert.deepEqual(offRes.products.map((p) => p.product_id).sort(), ['fresh', 'live', 'old', 'undated']);
    assert.equal(offRes.total, 4);

    process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'shadow';
    await captureLoggerInfo(async (entries) => {
      const shadowRes = await buildDiscoveryFeedOnce(payload, { candidateProducts: candidates, nowMs: NOW_MS });
      assert.deepEqual(shadowRes.products.map((p) => p.product_id).sort(), ['fresh', 'live', 'old', 'undated']);
      const logEntry = entries.find((e) => e.msg === 'discovery_feed_old_price' && e.fields.lane === 'browse_feed');
      assert.ok(logEntry);
      assert.equal(logEntry.fields.lose_price, 2);
      assert.equal(logEntry.fields.old, 1);
      assert.equal(logEntry.fields.undated, 1);
    });

    process.env.DISCOVERY_FEED_OLD_PRICE_WITHHOLD = 'on';
    const onRes = await buildDiscoveryFeedOnce(payload, { candidateProducts: candidates, nowMs: NOW_MS });
    assert.deepEqual(onRes.products.map((p) => p.product_id).sort(), ['fresh', 'live']);
    assert.equal(onRes.total, 2);
  });
});

test('DISCOVERY_FEED_BOOT_WARMUP_MODE gates boot warmup (eager/lazy/off + unknown fallback) while lazy still populates on demand', async () => {
  assert.equal(getDiscoveryBootWarmupMode({}), 'eager');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: '' }), 'eager');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: 'EAGER' }), 'eager');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: 'bogus' }), 'eager');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: 'true' }), 'eager');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: ' lazy ' }), 'lazy');
  assert.equal(getDiscoveryBootWarmupMode({ DISCOVERY_FEED_BOOT_WARMUP_MODE: 'OFF' }), 'off');

  assert.deepEqual(getBuyerMarketWarmMarkets({ DISCOVERY_BUYER_MARKET_WARM_MARKETS: 'sg' }), ['SG']);
  assert.deepEqual(
    getBuyerMarketWarmMarkets({ DISCOVERY_BUYER_MARKET_WARM_MARKETS: 'sg', DISCOVERY_FEED_BOOT_WARMUP_MODE: 'bogus' }),
    ['SG'],
  );
  assert.deepEqual(
    getBuyerMarketWarmMarkets({ DISCOVERY_BUYER_MARKET_WARM_MARKETS: 'sg', DISCOVERY_FEED_BOOT_WARMUP_MODE: 'lazy' }),
    [],
  );
  assert.deepEqual(
    getBuyerMarketWarmMarkets({ DISCOVERY_BUYER_MARKET_WARM_MARKETS: 'sg', DISCOVERY_FEED_BOOT_WARMUP_MODE: 'off' }),
    [],
  );

  const quiet = { info: () => {}, warn: () => {} };
  let fetchCalls = 0;
  const fetchRows = async () => {
    fetchCalls += 1;
    return { products: [makeSgdProduct('sg1', { price_source: 'merchant_live' })], recallSummary: [], skipped: null };
  };

  const lazyOutcomes = await warmBuyerMarketPools({
    markets: ['SG'],
    fetchRows,
    log: quiet,
    env: { DISCOVERY_FEED_BOOT_WARMUP_MODE: 'lazy' },
  });
  assert.equal(fetchCalls, 0);
  assert.deepEqual(lazyOutcomes, [{ market: 'SG', skipped: 'boot_warmup_lazy' }]);

  const offOutcomes = await warmBuyerMarketPools({
    markets: ['SG'],
    fetchRows,
    log: quiet,
    env: { DISCOVERY_FEED_BOOT_WARMUP_MODE: 'off' },
  });
  assert.equal(fetchCalls, 0);
  assert.deepEqual(offOutcomes, [{ market: 'SG', skipped: 'boot_warmup_off' }]);

  // Under lazy mode, the first live SG request still populates the pool on demand
  await withEnv(
    {
      DISCOVERY_FEED_BOOT_WARMUP_MODE: 'lazy',
      DISCOVERY_BUYER_MARKET_WARM_MARKETS: 'SG',
      DISCOVERY_PRODUCTS_SEARCH_BASE_URL: 'http://catalog.test',
      DISCOVERY_PRODUCTS_SEARCH_API_KEY: 'test-key',
      DISCOVERY_COLD_START_QUERY_BASKET: 'serum',
    },
    async () => {
      let stepCalls = 0;
      const sgFallback = await applyBuyerMarketFallback({
        response: {
          status: 'success',
          success: true,
          products: [{ merchant_id: 'external_seed', product_id: 'usd_1', currency: 'USD', price: 20 }],
          metadata: {},
        },
        payload: {
          surface: 'browse_products',
          page: 1,
          limit: 24,
          buyer_market: 'SG',
          context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
        },
        fetchRows: (args) => fetchBuyerMarketSearchRows({
          ...args,
          fetchStepFn: async () => {
            stepCalls += 1;
            return {
              success: true,
              products: [makeSgdProduct('sg_live', { price_source: 'merchant_live' })],
              summary: { provider: 'products_search', returned: 1 },
            };
          },
          now: () => NOW_MS,
        }),
        buildOnce: async (_payload, options) => ({
          status: 'success',
          success: true,
          products: options.candidateProducts,
          metadata: { eligible_pool_count: options.candidateProducts.length },
        }),
      });
      assert.equal(stepCalls, 1);
      assert.equal(sgFallback.metadata.buyer_market_fallback.applied, true);
      assert.equal(sgFallback.products.length, 1);
      assert.equal(sgFallback.products[0].product_id, 'sg_live');
    },
  );
});
