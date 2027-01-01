'use strict';

// Acceptance and regression tests for dynamic multi-seller fallback in get_offers live-lane serve mode:
//   - Stale, unavailable, foreign, or seller-refused local Seller A giving way to live US Seller B
//     for the confirmed same variant on BOTH an empty local result (anchor recovery) and a full local list
//     (verified sellable live offer displacing unverified / OOS / stale / refused local slots).
//   - Post-verify filtering dropping variant_gone and currency_mismatch live-lane offers.
//   - Negative cases failing closed: different shade, wrong size (TIRTIR 100 mL vs 15 mL), wrong pack/refill,
//     conflicting GTIN, conflicting seller identity, unrelated product, unconfirmed match (including the
//     pivota-backend cap_without_image_gate likely+rules:gtin contract deadlock), timeouts never fabricating
//     a verified price, missing/assumed/unpriced market, stale stock, expired offers, disabled live access.
//   - Separate verification of same-item routing (get_offers) vs alternative-product routing (get_alternatives).
//   - Non-PII sentinel verification on all structured log lines.

const test = require('node:test');
const assert = require('node:assert/strict');

const liveLane = require('../src/services/liveLane/getOffersLiveLane');
const { anchorFromFallbackOffers } = require('../src/services/liveLane/getOffersAnchor');
const { runOnPartnerDoor, partnerDoorCall } = require('../src/services/liveLane/partnerDoorScope');
const { makeGetOffers, makeGetAlternatives } = require('../src/agentSignals/intelligenceReads');
const { createUcpLiveOfferReader } = require('../src/services/ucpLiveOfferRead');

const { createGetOffersLiveLane, ruleSettledIndicesOf, RULE_SETTLED_REQUIRES_LIVE_VERIFY } = liveLane;

const AGENT_A = 'agent_0123456789abcdef';
const SELLER_A_HOST = 'stale-seller-a.invalid';
const SELLER_B_HOST = 'live-us-seller-b.invalid';
const SELLER_C_HOST = 'live-us-seller-c.invalid';
const FOREIGN_SG_HOST = 'sg-clearance-a.invalid';

const keepLoopAlive = setInterval(() => {}, 1 << 30);
test.after(() => clearInterval(keepLoopAlive));

function clock(start = 1_800_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    info: (fields, msg) => lines.push({ level: 'info', fields, msg }),
    warn: (fields, msg) => lines.push({ level: 'warn', fields, msg }),
    error: (fields, msg) => lines.push({ level: 'error', fields, msg }),
  };
}

function onDoor(fn, door = { door: 'mcp', synthetic: false, startedAtMs: 1_800_000_000_000 }) {
  return runOnPartnerDoor(door, fn);
}

function makeCatalogProduct(host, variantId, {
  title = 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
  brand = 'Anua',
  variantTitle = '40g',
  priceMinor = 1800,
  currency = 'USD',
  available = true,
  gtin = null,
  expiresAt = null,
  productExpiresAt = null,
  extraVariants = [],
  storefront = host,
} = {}) {
  return {
    id: `gid://shopify/Product/${host}-${variantId}`,
    title,
    vendor: brand,
    brand,
    url: `https://${storefront}/products/anua-rice-enzyme-powder`,
    ...(productExpiresAt ? { expires_at: productExpiresAt } : {}),
    variants: [
      {
        id: `gid://shopify/ProductVariant/${variantId}`,
        title: variantTitle,
        price: { amount: priceMinor, currency },
        url: `https://${storefront}/products/anua-rice-enzyme-powder?shcgid=cg_1`,
        checkout_url: `https://${storefront}/cart/${variantId}:1`,
        seller: { domain: host },
        availability: { available },
        ...(gtin ? { gtin } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
      },
      ...extraVariants,
    ],
  };
}

function makeFakeCatalog(products, handler) {
  const calls = [];
  return {
    calls,
    searchForLiveLane: async (req) => {
      calls.push(req);
      if (handler) return handler(req);
      return { reason: 'ok', sent: true, products };
    },
  };
}

function makeFakeJudge(verdictFn) {
  const calls = [];
  return {
    calls,
    configured: () => true,
    judge: async (body, opts) => {
      calls.push({ body, opts });
      if (verdictFn) return verdictFn(body, opts);
      return {
        reason: 'ok',
        http_status: 200,
        payload: {
          judge_version: 'v1',
          mode: 'on',
          results: body.candidates.map((_, index) => ({ index, verdict: 'confirmed', reasons: ['rules:gtin'] })),
        },
      };
    },
  };
}

function makeLane({ catalog, judge, env = { LIVE_LANE_SERVE: 'on' }, now = clock().now, logger = captureLogger(), invokeContext = () => ({ auth_mode: 'api_key', agent_id: AGENT_A }) }) {
  return createGetOffersLiveLane({
    env,
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => Boolean(invokeContext()),
    invokeContext,
    now,
    logger,
  });
}

function makeLiveVerifier(statusByHost = {}) {
  return async (list) => ({
    offers: list.map((o) => {
      const host = o.merchant_domain || (o.execution_spec && o.execution_spec.merchant_domain);
      const spec = statusByHost[host];
      if (!spec) return o;
      if (spec.status === 'verified') {
        return {
          ...o,
          price: spec.price ?? o.price,
          currency: spec.currency ?? o.currency,
          in_stock: spec.in_stock ?? true,
          merchant_price_verified: true,
          stock_verified: true,
          live_read: { status: 'verified', checked_at: '2026-12-31T00:00:00.000Z' },
        };
      }
      if (spec.status === 'variant_gone') {
        return {
          ...o,
          in_stock: false,
          stock_verified: false,
          live_read: { status: 'variant_gone', checked_at: '2026-12-31T00:00:00.000Z' },
        };
      }
      if (spec.status === 'currency_mismatch') {
        return {
          ...o,
          merchant_price_verified: false,
          live_read: { status: 'currency_mismatch', checked_at: '2026-12-31T00:00:00.000Z' },
        };
      }
      return {
        ...o,
        live_read: { status: spec.status },
      };
    }),
    stats: { checked: list.length },
  });
}

// --- 1. Empty local result: stale, foreign, or refused Seller A gives way to live US Seller B ----------------

test('empty local result: stale requires_live_verification Seller A gives way to live verified US Seller B', async () => {
  const logger = captureLogger();
  const catalog = makeFakeCatalog([
    makeCatalogProduct(SELLER_A_HOST, '111001', { priceMinor: 1500 }), // stale Seller A must be excluded
    makeCatalogProduct(SELLER_B_HOST, '222001', { priceMinor: 1850, gtin: '08809640732512' }),
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, logger });

  const staleSellerA = {
    offer_id: 'of_stale_a',
    merchant_id: 'm_a',
    merchant_name: 'Stale Seller A',
    merchant_domain: SELLER_A_HOST,
    price: 16.0,
    currency: 'USD',
    in_stock: true,
    requires_live_verification: { reason: 'price_stale', lookup_variant_id: '111001' },
    url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
    source: {
      title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
      brand: 'Anua',
      variant_title: '40g',
      gtin: '08809640732512',
    },
    execution_spec: { merchant_domain: SELLER_A_HOST, variant_id: '111001' },
  };

  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [staleSellerA], product_group_id: 'pg_anua' }),
    readOffersLive: makeLiveVerifier({
      [SELLER_A_HOST]: { status: 'skipped' }, // Seller A fails live check -> withheldUnverified = 1
      [SELLER_B_HOST]: { status: 'verified', price: 18.5, in_stock: true },
    }),
    liveLane: lane,
  })({ product_id: 'sig_1f4b91e5c555df0bef1e79922f015629', market: 'US' }));

  assert.equal(catalog.calls.length, 1);
  assert.equal(judge.calls.length, 1);
  assert.deepEqual(judge.calls[0].body.candidates.map((c) => c.host), [SELLER_B_HOST], 'stale Seller A excluded');
  assert.equal(out.metadata.withheld_unverified_count, 1);
  assert.equal(out.metadata.reason, undefined, 'rescued answer is not empty');
  assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' });
  assert.equal(out.signals.length, 1);
  assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST);
  assert.equal(out.signals[0].value.merchant_price_verified, true);
  assert.equal(out.signals[0].value.stock_verified, true);
  assert.equal(out.signals[0].value.price_is_informational, false);
  assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST);
  assert.equal(out.best_offer.value.price, 18.5);

  const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
  assert.equal(serveLog.fields.anchor_source, 'withheld_unverified');
  assert.equal(JSON.stringify(logger.lines).includes(SELLER_A_HOST), false, 'no host PII in logs');
  assert.equal(JSON.stringify(logger.lines).includes(SELLER_B_HOST), false, 'no host PII in logs');
});

test('empty local result: foreign SGD Seller A gives way to live verified US Seller B without cross-currency price pollution', async () => {
  const logger = captureLogger();
  const catalog = makeFakeCatalog([
    makeCatalogProduct(FOREIGN_SG_HOST, '333001', { priceMinor: 2400 }),
    makeCatalogProduct(SELLER_B_HOST, '222002', { priceMinor: 1900 }),
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, logger });

  const foreignSgSellerA = {
    offer_id: 'of_sg_a',
    merchant_id: 'm_sg',
    merchant_name: 'SG Seller',
    merchant_domain: FOREIGN_SG_HOST,
    price: 2400, // high foreign amount to verify anchor drops foreign price
    currency: 'SGD',
    in_stock: true,
    url: `https://${FOREIGN_SG_HOST}/products/anua-rice-enzyme-powder`,
    source: {
      title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
      brand: 'Anua',
      variant_title: '40g',
    },
  };

  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [foreignSgSellerA], product_group_id: 'pg_anua' }),
    readOffersLive: makeLiveVerifier({
      [SELLER_B_HOST]: { status: 'verified', price: 19.0, currency: 'USD', in_stock: true },
    }),
    liveLane: lane,
  })({ product_id: 'sig_1f4b91e5c555df0bef1e79922f015629', market: 'US' }));

  assert.equal(judge.calls.length, 1);
  assert.equal(judge.calls[0].body.anchor.price, null, 'foreign SGD price stripped from US anchor');
  assert.equal(judge.calls[0].body.anchor.currency, null, 'foreign SGD currency stripped from US anchor');
  assert.equal(out.metadata.withheld_other_currency_count, 1);
  assert.equal(out.signals.length, 1);
  assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST);
  assert.equal(out.signals[0].value.currency, 'USD');
  assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST);

  const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
  assert.equal(serveLog.fields.anchor_source, 'withheld_currency');
});

test('empty local result: seller-admission refused Seller A (links only) gives way to live verified US Seller B at limit=1', async () => {
  const logger = captureLogger();
  const catalog = makeFakeCatalog([
    makeCatalogProduct(SELLER_A_HOST, '111001', { priceMinor: 1600 }),
    makeCatalogProduct(SELLER_B_HOST, '222003', { priceMinor: 2100 }),
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, logger });

  const refusedSellerA = {
    offer_id: 'of_refused_a',
    merchant_id: 'm_refused',
    merchant_name: 'Refused Seller A',
    merchant_domain: SELLER_A_HOST,
    price: 16.0,
    currency: 'USD',
    in_stock: true,
    url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
    source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
  };

  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [refusedSellerA], product_group_id: 'pg_anua' }),
    readOffersLive: makeLiveVerifier({
      [SELLER_B_HOST]: { status: 'verified', price: 21.0, in_stock: true },
    }),
    liveLane: lane,
  })(
    { product_id: 'sig_anua', market: 'US', limit: 1 },
    {
      checkSellerOffers: async (list) => {
        const refused = new Map();
        for (const offer of list) {
          if (offer.merchant_domain === SELLER_A_HOST) {
            refused.set(offer, { reason: 'seller_not_admitted', url: offer.url });
          }
        }
        return refused;
      },
    },
  ));

  assert.equal(out.signals.length, 1);
  assert.equal(out.metadata.offer_count, 1);
  assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST);
  assert.equal(out.signals[0].value.merchant_price_verified, true);
  assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST);

  const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
  assert.equal(serveLog.fields.anchor_source, 'withheld_seller_refused');
});

// --- 2. Full local list: unverified or unavailable Seller A gives way to live verified US Seller B -----------

test('full local list (limit=1): unverified or out-of-stock local Seller A gives way to verified in-stock live US Seller B', async () => {
  for (const [label, localOffer] of [
    ['unverified_local', {
      offer_id: 'of_local_unverified',
      merchant_id: 'm_a',
      merchant_name: 'Unverified Local A',
      merchant_domain: SELLER_A_HOST,
      price: 15.0,
      currency: 'USD',
      in_stock: true,
      merchant_price_verified: false,
      stock_verified: null,
      url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
      source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
    }],
    ['oos_local', {
      offer_id: 'of_local_oos',
      merchant_id: 'm_a',
      merchant_name: 'OOS Local A',
      merchant_domain: SELLER_A_HOST,
      price: 15.0,
      currency: 'USD',
      availability: 'out_of_stock',
      in_stock: false,
      merchant_price_verified: true,
      stock_verified: true,
      url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
      source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
    }],
  ]) {
    const logger = captureLogger();
    const catalog = makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '222004', { priceMinor: 1950 })]);
    const judge = makeFakeJudge();
    const lane = makeLane({ catalog, judge, logger });

    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: [localOffer], product_group_id: 'pg_anua' }),
      readOffersLive: makeLiveVerifier({
        [SELLER_B_HOST]: { status: 'verified', price: 19.5, in_stock: true },
      }),
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US', limit: 1 }));

    assert.equal(catalog.calls.length, 1, `${label}: live lane ran despite full unverified/OOS list`);
    assert.equal(out.signals.length, 1, label);
    assert.equal(out.metadata.offer_count, 1, label);
    assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST, `${label}: verified live US Seller B displaced Seller A`);
    assert.equal(out.signals[0].value.merchant_price_verified, true, label);
    assert.equal(out.signals[0].value.stock_verified, true, label);
    assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST, label);
    const verifyLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_verify');
    assert.equal(verifyLog.fields.displaced_local_count, 1, label);
    assert.equal(verifyLog.fields.verified, 1, label);
  }
});

test('full local list (limit=3): verified live US Seller B ranks ahead of unverified local offers and post-verify drops variant_gone and currency_mismatch', async () => {
  const logger = captureLogger();
  const catalog = makeFakeCatalog([
    makeCatalogProduct(SELLER_B_HOST, '222005', { priceMinor: 2000 }), // verified USD in-stock -> admitted
    makeCatalogProduct(SELLER_C_HOST, '222006', { priceMinor: 1700 }), // variant_gone on live read -> dropped!
    makeCatalogProduct('wrong-cur.invalid', '222007', { priceMinor: 1600 }), // currency_mismatch on live read -> dropped!
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, logger });

  const localThree = [1, 2, 3].map((i) => ({
    offer_id: `of_local_${i}`,
    merchant_id: `m_local_${i}`,
    merchant_name: `Local ${i}`,
    merchant_domain: `local-${i}.invalid`,
    price: 25 + i,
    currency: 'USD',
    in_stock: true,
    merchant_price_verified: false,
    stock_verified: null,
    url: `https://local-${i}.invalid/products/anua-rice-enzyme-powder`,
    source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
  }));

  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: localThree, product_group_id: 'pg_anua' }),
    readOffersLive: makeLiveVerifier({
      [SELLER_B_HOST]: { status: 'verified', price: 20.0, in_stock: true },
      [SELLER_C_HOST]: { status: 'variant_gone' },
      'wrong-cur.invalid': { status: 'currency_mismatch' },
    }),
    liveLane: lane,
  })({ product_id: 'sig_anua', market: 'US', limit: 3 }));

  assert.equal(out.signals.length, 3);
  assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST, 'verified live US Seller B at slot 1');
  assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST);
  assert.equal(out.signals.some((s) => s.value.merchant_domain === SELLER_C_HOST), false, 'variant_gone live offer dropped');
  assert.equal(out.signals.some((s) => s.value.merchant_domain === 'wrong-cur.invalid'), false, 'currency_mismatch live offer dropped');

  const verifyLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_verify');
  assert.equal(verifyLog.fields.verified, 1);
  assert.equal(verifyLog.fields.dropped_gone, 1);
  assert.equal(verifyLog.fields.dropped_currency, 1);
  assert.equal(verifyLog.fields.displaced_local_count, 1);
});

// --- 3. Negative cases MUST fail closed ----------------------------------------------------------------------

test('negative cases: different shade, wrong size (TIRTIR 100 mL vs 15 mL), wrong pack/refill, and conflicting GTIN fail closed', async () => {
  const cases = [
    [
      'different_shade_catkin',
      {
        title: 'CATKIN Tinted Glossy Lip Balm',
        brand: 'Catkin',
        variant_title: 'C05 SUNFLOWER',
      },
      makeCatalogProduct(SELLER_B_HOST, '400001', {
        title: 'CATKIN Tinted Glossy Lip Balm',
        brand: 'Catkin',
        variantTitle: 'C01 ANTHURIUM',
        extraVariants: [{
          id: 'gid://shopify/ProductVariant/400002',
          title: 'C02 TULIP',
          price: { amount: 1200, currency: 'USD' },
          url: `https://${SELLER_B_HOST}/products/catkin-balm`,
          checkout_url: `https://${SELLER_B_HOST}/cart/400002:1`,
          seller: { domain: SELLER_B_HOST },
          availability: { available: true },
        }],
      }),
    ],
    [
      'wrong_size_tirtir_100ml_vs_15ml',
      {
        title: 'TIRTIR Collagen Lifting Eye Cream 100ml',
        brand: 'TIRTIR',
        variant_title: '100 mL',
      },
      makeCatalogProduct(SELLER_B_HOST, '400003', {
        title: 'TIRTIR Collagen Lifting Eye Cream (15ml)',
        brand: 'TIRTIR',
        variantTitle: '15 mL',
      }),
    ],
    [
      'wrong_pack_2pack_vs_single',
      {
        title: 'COSRX Full Fit Propolis Synergy Toner 150ml',
        brand: 'COSRX',
        variant_title: '150 mL',
      },
      makeCatalogProduct(SELLER_B_HOST, '400004', {
        title: 'COSRX Full Fit Propolis Synergy Toner 150ml 2-Pack',
        brand: 'COSRX',
        variantTitle: '2-Pack',
      }),
    ],
    [
      'wrong_refill_vs_full_size',
      {
        title: 'HERA Reflection Skin Glow Cushion Foundation 15g',
        brand: 'HERA',
        variant_title: 'Full Size',
      },
      makeCatalogProduct(SELLER_B_HOST, '400005', {
        title: 'HERA Reflection Skin Glow Cushion Foundation 15g Refill',
        brand: 'HERA',
        variantTitle: 'Refill',
      }),
    ],
    [
      'conflicting_gtin',
      {
        title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
        brand: 'Anua',
        variant_title: '40g',
        gtin: '08809640732512',
      },
      makeCatalogProduct(SELLER_B_HOST, '400006', {
        title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
        brand: 'Anua',
        variantTitle: '40g',
        gtin: '08809640739999',
      }),
    ],
  ];

  for (const [label, source, candidateProduct] of cases) {
    const logger = captureLogger();
    const catalog = makeFakeCatalog([candidateProduct]);
    const judge = makeFakeJudge();
    const lane = makeLane({ catalog, judge, logger });

    const localStale = {
      offer_id: 'of_a',
      merchant_id: 'm_a',
      merchant_domain: SELLER_A_HOST,
      price: 20,
      currency: 'USD',
      requires_live_verification: { reason: 'price_stale', lookup_variant_id: '100001' },
      url: `https://${SELLER_A_HOST}/products/item`,
      source,
      execution_spec: { merchant_domain: SELLER_A_HOST, variant_id: '100001' },
    };

    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: [localStale], product_group_id: 'pg_neg' }),
      readOffersLive: makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' } }),
      liveLane: lane,
    })({ product_id: 'sig_neg', market: 'US' }));

    assert.equal(judge.calls.length, 0, `${label}: conflicting candidate dropped before judge`);
    assert.equal(out.signals.length, 0, `${label}: no offer served`);
    assert.equal(out.metadata.live_lane.status, 'no_candidates', label);
  }
});

test('negative cases: unrelated product, LLM-only likely, family-grain rules:text, veto/conflict/truncation, and duplicate indices fail closed', async () => {
  for (const [label, judgeResults, expectedStatus] of [
    ['unrelated_not_shown', [{ index: 0, verdict: 'not_shown', reasons: ['matcher:different'] }], 'no_confirmed'],
    ['llm_only_likely_blocked', [{ index: 0, verdict: 'likely', reasons: ['unknown:image'], grain: 'variant' }], 'no_confirmed'],
    ['rules_text_family_grain_blocked', [{ index: 0, verdict: 'likely', reasons: ['rules:text', 'unknown:image'], grain: 'family' }], 'no_confirmed'],
    ['rules_text_unknown_shade_blocked', [{ index: 0, verdict: 'likely', reasons: ['rules:text', 'unknown:image', 'unknown:shade'], grain: 'variant' }], 'no_confirmed'],
    ['rules_gtin_truncated_blocked', [{ index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image', 'partner_text_truncated'], grain: 'variant' }], 'no_confirmed'],
    ['rules_gtin_field_differ_blocked', [{ index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant', fields: { size: 'differ' } }], 'no_confirmed'],
    ['duplicate_conflicting_index_blocked', [
      { index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' },
      { index: 0, verdict: 'not_shown', reasons: ['veto:size_mismatch'] },
    ], 'no_confirmed'],
  ]) {
    const catalog = makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '500001', { gtin: '08809640732512' })]);
    const judge = makeFakeJudge(() => ({
      reason: 'ok',
      http_status: 200,
      payload: { judge_version: 'v1', mode: 'shadow', results: judgeResults },
    }));
    const lane = makeLane({ catalog, judge });
    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({
        offers: [{
          offer_id: 'of_a',
          merchant_id: 'm_a',
          merchant_domain: SELLER_A_HOST,
          price: 18,
          currency: 'USD',
          requires_live_verification: { reason: 'price_stale', lookup_variant_id: '100001' },
          url: `https://${SELLER_A_HOST}/products/anua`,
          source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g', gtin: '08809640732512' },
        }],
        product_group_id: 'pg_anua',
      }),
      readOffersLive: makeLiveVerifier({
        [SELLER_A_HOST]: { status: 'skipped' },
        [SELLER_B_HOST]: { status: 'verified', price: 18.0, currency: 'USD', in_stock: true },
      }),
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US' }));

    assert.equal(out.signals.length, 0, label);
    assert.equal(out.metadata.live_lane.status, expectedStatus, label);
    assert.equal(out.metadata.live_lane.added_offers_count, 0, label);
  }
});

test('Founder Policy Option (a): ruleSettledIndicesOf admits ONLY deterministic rules:gtin / variant-grain rules:text with zero conflicts', () => {
  const payload = {
    results: [
      // 0: exact rules:gtin + unknown:image (variant) -> ADMIT
      { index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant', fields: { brand: 'agree', size: 'agree', shade: 'not_applicable' } },
      // 1: exact rules:gtin + unknown:image + unknown:price (size omitted from title -> family, GS1 GTIN-14 names one variant) -> ADMIT
      { index: 1, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image', 'unknown:price'], grain: 'family', fields: { brand: 'agree', size: 'unknown', shade: 'not_applicable', price: 'unknown' } },
      // 2: exact rules:text + unknown:image + unknown:price (variant) -> ADMIT
      { index: 2, verdict: 'likely', reasons: ['rules:text', 'unknown:image', 'unknown:price'], grain: 'variant', fields: { brand: 'agree', line: 'agree', size: 'agree', shade: 'agree', form: 'agree', price: 'unknown' } },
      // 3: rules:text with family grain -> REJECT
      { index: 3, verdict: 'likely', reasons: ['rules:text', 'unknown:image'], grain: 'family' },
      // 4: pure LLM-only likely -> REJECT
      { index: 4, verdict: 'likely', reasons: ['unknown:image'], grain: 'variant' },
      // 5: likely with floor/unknown:line/unknown:shade -> REJECT
      { index: 5, verdict: 'likely', reasons: ['rules:text', 'unknown:image', 'unknown:line'], grain: 'variant' },
      // 6: likely with fields.shade === 'differ' -> REJECT
      { index: 6, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant', fields: { shade: 'differ' } },
      // 7: duplicate index (even if first was valid) -> REJECT
      { index: 7, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' },
      { index: 7, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' },
      // 8: verdict confirmed belongs to confirmedIndicesOf, not ruleSettledIndicesOf -> NOT in ruleSettled
      { index: 8, verdict: 'confirmed', reasons: ['rules:gtin'] },
      // 9: missing reasons -> REJECT
      { index: 9, verdict: 'likely', grain: 'variant' },
    ],
  };
  assert.deepEqual([...ruleSettledIndicesOf(payload, 10)].sort((a, b) => a - b), [0, 1, 2]);
});

test('Founder Policy Option (a): backend cap_without_image_gate likely + rules:gtin / variant rules:text serves ONLY when live-verified in declared market currency', async () => {
  // 1. Positive: rules:gtin + unknown:image (mode: 'shadow', exact real pivota-backend contract) + live UCP verified USD in-stock -> SERVED!
  for (const [label, judgeResult, anchorMode] of [
    [
      'rules_gtin_live_verified',
      { index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant', fields: { brand: 'agree', line: 'agree', size: 'agree', shade: 'not_applicable', form: 'agree', price: 'agree' } },
      'withheld_unverified',
    ],
    [
      'rules_text_variant_offerless_catalog_identity',
      { index: 0, verdict: 'likely', reasons: ['rules:text', 'unknown:image', 'unknown:price'], grain: 'variant', fields: { brand: 'agree', line: 'agree', size: 'agree', shade: 'not_applicable', form: 'agree', price: 'unknown' } },
      'catalog_identity',
    ],
  ]) {
    const logger = captureLogger();
    const catalog = makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '510001', { priceMinor: 1850, gtin: '08809640732512' })]);
    const judge = makeFakeJudge(() => ({
      reason: 'ok',
      http_status: 200,
      payload: { judge_version: 'v1', mode: 'shadow', results: [judgeResult] },
    }));
    const lane = makeLane({ catalog, judge, logger });

    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => (anchorMode === 'catalog_identity'
        ? { offers: [], product_group_id: null }
        : {
            offers: [{
              offer_id: 'of_a',
              merchant_id: 'm_a',
              merchant_domain: SELLER_A_HOST,
              price: 18,
              currency: 'USD',
              requires_live_verification: { reason: 'price_stale', lookup_variant_id: '100001' },
              url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
              source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g', gtin: '08809640732512' },
            }],
            product_group_id: 'pg_anua',
          }),
      resolveProductAnchor: anchorMode === 'catalog_identity'
        ? async ({ productId }) => ({
            pivota_signature_id: productId,
            title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
            brand: 'Anua',
            canonical_url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
            product_payload: { gtin: '08809640732512' },
          })
        : undefined,
      readOffersLive: makeLiveVerifier({
        [SELLER_A_HOST]: { status: 'skipped' },
        [SELLER_B_HOST]: { status: 'verified', price: 18.5, currency: 'USD', in_stock: true },
      }),
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US' }));

    assert.equal(out.signals.length, 1, label);
    assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' }, label);
    assert.equal(out.signals[0].value.merchant_domain, SELLER_B_HOST, label);
    assert.equal(out.signals[0].value.merchant_price_verified, true, label);
    assert.equal(out.signals[0].value.stock_verified, true, label);
    assert.equal(out.signals[0].value.price_is_informational, false, label);
    assert.equal(out.best_offer.value.merchant_domain, SELLER_B_HOST, label);
    assert.equal(Object.getOwnPropertySymbols(out.signals[0].value).includes(RULE_SETTLED_REQUIRES_LIVE_VERIFY), false, label);
    assert.equal(JSON.stringify(out).includes('ruleSettled'), false, `${label}: no internal marker leaked`);

    const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
    assert.equal(serveLog.fields.verdict_rule_settled, 1, label);
    assert.equal(serveLog.fields.anchor_source, anchorMode, label);
  }

  // 2. Mandatory live-verify gate: Option (a) offer MUST BE DROPPED whenever readOffersLive does not verify in-stock USD.
  const dropCases = [
    ['readOffersLive_absent', undefined, 'dropped_unverified_rule_settled'],
    ['readOffersLive_not_ucp', makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' }, [SELLER_B_HOST]: { status: 'not_ucp' } }), 'dropped_unverified_rule_settled'],
    ['readOffersLive_skipped', makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' }, [SELLER_B_HOST]: { status: 'skipped' } }), 'dropped_unverified_rule_settled'],
    ['readOffersLive_variant_gone', makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' }, [SELLER_B_HOST]: { status: 'variant_gone' } }), 'dropped_gone'],
    ['readOffersLive_currency_mismatch', makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' }, [SELLER_B_HOST]: { status: 'currency_mismatch' } }), 'dropped_currency'],
    ['readOffersLive_verified_oos', makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' }, [SELLER_B_HOST]: { status: 'verified', price: 18.5, currency: 'USD', in_stock: false } }), 'dropped_oos_rule_settled'],
    ['readOffersLive_throws', async (list) => {
      if (list.some((o) => o.source === 'shopify_global_catalog')) throw new Error('ucp_boom');
      return { offers: list, stats: { checked: 0 } };
    }, 'dropped_unverified_rule_settled'],
    ['readOffersLive_timeout', (list) => {
      if (list.some((o) => o.source === 'shopify_global_catalog')) return new Promise(() => {});
      return Promise.resolve({ offers: list, stats: { checked: 0 } });
    }, 'dropped_unverified_rule_settled'],
  ];

  for (const [label, reader, expectedCounter] of dropCases) {
    const logger = captureLogger();
    const isTimeout = label === 'readOffersLive_timeout';
    const lane = makeLane({
      catalog: makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '520001', { priceMinor: 1850, gtin: '08809640732512' })]),
      judge: makeFakeJudge(() => ({
        reason: 'ok',
        http_status: 200,
        payload: { judge_version: 'v1', mode: 'shadow', results: [{ index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' }] },
      })),
      env: isTimeout ? { LIVE_LANE_SERVE: 'on', LIVE_LANE_SERVE_BUDGET_MS: '750' } : { LIVE_LANE_SERVE: 'on' },
      now: isTimeout ? Date.now : clock().now,
      logger,
    });
    const out = await onDoor(() => makeGetOffers({
      now: isTimeout ? Date.now : clock().now,
      fetchOffers: async () => ({
        offers: [{
          offer_id: 'of_a',
          merchant_id: 'm_a',
          merchant_domain: SELLER_A_HOST,
          price: 18,
          currency: 'USD',
          requires_live_verification: { reason: 'price_stale', lookup_variant_id: '100001' },
          url: `https://${SELLER_A_HOST}/products/anua-rice-enzyme-powder`,
          source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g', gtin: '08809640732512' },
        }],
        product_group_id: 'pg_anua',
      }),
      readOffersLive: reader,
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US' }), { door: 'mcp', synthetic: false, startedAtMs: isTimeout ? Date.now() : clock().now() });

    assert.equal(out.signals.length, 0, `${label}: rule-settled offer MUST NOT serve unverified/OOS`);
    assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 0, status: 'no_candidates' }, label);
    assert.equal(out.metadata.reason, 'offer_needs_live_verification', label);
    const verifyLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_verify');
    assert.equal(verifyLog.fields[expectedCounter], 1, `${label}: expected ${expectedCounter}=1`);
  }
});

test('Founder Policy Option (a): real UCP live reader verifies handle agreement, drops mismatched/missing handle, and enforces seller admission + limit=1 fallback', async () => {
  const buildUcpReader = (handleByVariant) => createUcpLiveOfferReader({
    mode: 'enforce',
    now: clock().now,
    ucpClient: {
      discoverEndpoint: async (origin) => ({ status: 200, mcpEndpoint: `${origin}/api/ucp/mcp` }),
      lookupCatalog: async (_endpoint, { ids }) => ({
        ok: true,
        status: 200,
        response: {
          jsonrpc: '2.0',
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ucp: { version: '2026-08-25' },
                products: ids.map((gid) => {
                  const num = gid.split('/').pop();
                  const spec = handleByVariant[num];
                  if (!spec) return null;
                  return {
                    id: `gid://shopify/Product/${num}`,
                    ...(spec.handle ? { handle: spec.handle } : {}),
                    variants: [{
                      id: gid,
                      price: { amount: spec.minor, currency: spec.currency },
                      availability: { available: spec.available },
                    }],
                  };
                }).filter(Boolean),
              }),
            }],
          },
        },
      }),
    },
  });

  // 1. Real UCP reader: matching handle -> ADMITTED; mismatched handle & missing handle -> DROPPED.
  for (const [label, handle, expectedSignals, expectedField] of [
    ['matching_ucp_handle_admitted', 'anua-rice-enzyme-powder', 1, 'verified'],
    ['mismatched_ucp_handle_dropped', 'different-product-handle', 0, 'dropped_handle_mismatch'],
    ['missing_ucp_handle_dropped', null, 0, 'dropped_unverified_rule_settled'],
  ]) {
    const logger = captureLogger();
    const ucpReader = buildUcpReader({
      530001: { handle, minor: 1900, currency: 'USD', available: true },
    });
    const lane = makeLane({
      catalog: makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '530001', { priceMinor: 1900, gtin: '08809640732512' })]),
      judge: makeFakeJudge(() => ({
        reason: 'ok',
        http_status: 200,
        payload: { judge_version: 'v1', mode: 'shadow', results: [{ index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' }] },
      })),
      logger,
    });
    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: [], product_group_id: null }),
      resolveProductAnchor: async ({ productId }) => ({
        pivota_signature_id: productId,
        title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
        brand: 'Anua',
        product_payload: { gtin: '08809640732512' },
      }),
      readOffersLive: (offers, ctx) => ucpReader.readOffers(offers, ctx),
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US' }));

    assert.equal(out.signals.length, expectedSignals, label);
    const verifyLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_verify');
    assert.equal(verifyLog.fields[expectedField], 1, `${label}: expected ${expectedField}=1`);
  }

  // 2. Seller admission on live-lane offers: refused live seller (and throwing checkSellerOffers) fail closed.
  for (const [label, checkSellerOffers] of [
    ['refused_live_seller', async (list) => new Map(list.filter((o) => o.merchant_domain === SELLER_B_HOST).map((o) => [o, { reason: 'seller_blocked', url: o.url }]))],
    ['throwing_seller_check', async () => { throw new Error('seller_proof_down'); }],
  ]) {
    const logger = captureLogger();
    const lane = makeLane({
      catalog: makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '540001', { priceMinor: 1900, gtin: '08809640732512' })]),
      judge: makeFakeJudge(() => ({
        reason: 'ok',
        http_status: 200,
        payload: { judge_version: 'v1', mode: 'shadow', results: [{ index: 0, verdict: 'likely', reasons: ['rules:gtin', 'unknown:image'], grain: 'variant' }] },
      })),
      logger,
    });
    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: [], product_group_id: null }),
      resolveProductAnchor: async ({ productId }) => ({
        pivota_signature_id: productId,
        title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
        brand: 'Anua',
        product_payload: { gtin: '08809640732512' },
      }),
      readOffersLive: makeLiveVerifier({ [SELLER_B_HOST]: { status: 'verified', price: 19.0, currency: 'USD', in_stock: true } }),
      liveLane: lane,
    })({ product_id: 'sig_anua', market: 'US' }, { checkSellerOffers }));

    assert.equal(out.signals.length, 0, label);
    assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 0, status: 'no_candidates' }, label);
    const verifyLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_verify');
    assert.equal(verifyLog.fields.dropped_seller_refused, 1, label);
  }

  // 3. Multi-seller fallback at limit=1: if first rule-settled seller fails live UCP check (not_ucp), second verified seller still serves!
  const laneFallback = makeLane({
    catalog: makeFakeCatalog([
      makeCatalogProduct(SELLER_B_HOST, '550001', { priceMinor: 1700, gtin: '08809640732512' }),
      makeCatalogProduct(SELLER_C_HOST, '550002', { priceMinor: 1950, gtin: '08809640732512' }),
    ]),
    judge: makeFakeJudge((body) => ({
      reason: 'ok',
      http_status: 200,
      payload: {
        judge_version: 'v1',
        mode: 'shadow',
        results: body.candidates.map((_, index) => ({
          index,
          verdict: 'likely',
          reasons: ['rules:gtin', 'unknown:image'],
          grain: 'variant',
        })),
      },
    })),
  });
  const outLimit1 = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [], product_group_id: null }),
    resolveProductAnchor: async ({ productId }) => ({
      pivota_signature_id: productId,
      title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
      brand: 'Anua',
      product_payload: { gtin: '08809640732512' },
    }),
    readOffersLive: makeLiveVerifier({
      [SELLER_B_HOST]: { status: 'not_ucp' },
      [SELLER_C_HOST]: { status: 'verified', price: 19.5, currency: 'USD', in_stock: true },
    }),
    liveLane: laneFallback,
  })({ product_id: 'sig_anua', market: 'US', limit: 1 }));

  assert.equal(outLimit1.signals.length, 1);
  assert.equal(outLimit1.signals[0].value.merchant_domain, SELLER_C_HOST);
  assert.equal(outLimit1.signals[0].value.merchant_price_verified, true);
  assert.deepEqual(outLimit1.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' });
});

test('negative cases: readOffersLive timeout never fabricates verified price and never displaces local offer at cap', async () => {
  // At 650 ms the judge has exactly 200 ms after its two reserves. A
  // single wall-clock tick would skip the verifier we intend to exercise.
  const c = clock();
  let hungReads = 0;
  const logger = captureLogger();
  const catalog = makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '600001', { priceMinor: 1400 })]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, env: { LIVE_LANE_SERVE: 'on', LIVE_LANE_SERVE_BUDGET_MS: '650' }, now: c.now, logger });

  const localUnverified = {
    offer_id: 'of_local_1',
    merchant_id: 'm_a',
    merchant_domain: SELLER_A_HOST,
    price: 22.0,
    currency: 'USD',
    in_stock: true,
    merchant_price_verified: false,
    stock_verified: null,
    url: `https://${SELLER_A_HOST}/products/anua`,
    source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
  };

  // Hanging readOffersLive simulates live merchant timeout within remaining budget.
  const hangingRead = (list) => {
    if (list.some((o) => o.source === 'shopify_global_catalog')) {
      hungReads += 1;
      return new Promise(() => {});
    }
    return Promise.resolve({ offers: list, stats: { checked: 0 } });
  };

  const outFull = await onDoor(() => makeGetOffers({
    now: c.now,
    fetchOffers: async () => ({ offers: [localUnverified], product_group_id: 'pg_anua' }),
    readOffersLive: hangingRead,
    liveLane: lane,
  })({ product_id: 'sig_anua', market: 'US', limit: 1 }), { door: 'mcp', synthetic: false, startedAtMs: c.now() });

  assert.equal(hungReads, 1);
  assert.equal(outFull.signals.length, 1);
  assert.equal(outFull.signals[0].value.merchant_id, 'm_a', 'timed-out unverified live offer cannot displace local offer');
  assert.equal(outFull.signals[0].value.merchant_price_verified, false);

  // Empty local list with timed-out readOffersLive keeps informational flags honest (never verified).
  const lane2 = makeLane({
    catalog: makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '600002', { priceMinor: 1400 })]),
    judge: makeFakeJudge(),
    env: { LIVE_LANE_SERVE: 'on', LIVE_LANE_SERVE_BUDGET_MS: '650' },
    now: c.now,
  });
  const outEmpty = await onDoor(() => makeGetOffers({
    now: c.now,
    fetchOffers: async () => ({
      offers: [{ ...localUnverified, requires_live_verification: { reason: 'price_stale', lookup_variant_id: '111' } }],
      product_group_id: 'pg_anua',
    }),
    readOffersLive: hangingRead,
    liveLane: lane2,
  })({ product_id: 'sig_anua', market: 'US', limit: 3 }), { door: 'mcp', synthetic: false, startedAtMs: c.now() });

  assert.equal(hungReads, 2);
  assert.equal(outEmpty.signals.length, 1);
  assert.equal(outEmpty.signals[0].value.merchant_price_verified, false, 'timeout must not fabricate verified price');
  assert.equal(outEmpty.signals[0].value.stock_verified, false, 'timeout must not fabricate verified stock');
  assert.equal(outEmpty.signals[0].value.price_is_informational, true);
});

test('negative cases: expired live offers, missing/assumed market, stale stock, and disabled live access preserve restrictions', async () => {
  const c = clock(Date.UTC(2026, 11, 31, 12, 0, 0));

  // 1. Expired live candidate is rejected before judge.
  const expiredCatalog = makeFakeCatalog([
    makeCatalogProduct(SELLER_B_HOST, '700001', { expiresAt: '2026-12-30' }),
    makeCatalogProduct(SELLER_C_HOST, '700002', { productExpiresAt: '2026-06-19T00:00:00Z' }),
  ]);
  const judge = makeFakeJudge();
  const logger = captureLogger();
  const lane = makeLane({ catalog: expiredCatalog, judge, now: c.now, logger });
  const outExpired = await onDoor(() => makeGetOffers({
    now: c.now,
    fetchOffers: async () => ({
      offers: [{
        offer_id: 'of_a',
        merchant_id: 'm_a',
        merchant_domain: SELLER_A_HOST,
        price: 18,
        currency: 'USD',
        requires_live_verification: { reason: 'price_stale', lookup_variant_id: '111' },
        url: `https://${SELLER_A_HOST}/products/anua`,
        source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
      }],
      product_group_id: 'pg_anua',
    }),
    readOffersLive: makeLiveVerifier({ [SELLER_A_HOST]: { status: 'skipped' } }),
    liveLane: lane,
  })({ product_id: 'sig_anua', market: 'US' }), { door: 'mcp', synthetic: false, startedAtMs: c.now() });

  assert.equal(judge.calls.length, 0);
  assert.equal(outExpired.signals.length, 0);
  assert.equal(outExpired.metadata.reason, 'offer_needs_live_verification');
  const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
  assert.equal(serveLog.fields.variants_dropped_expired, 2);

  // 2. Missing market, assumed market, and disabled live access (off / LIVE_LANE_STOP) never invoke catalog search.
  for (const [label, env, params] of [
    ['missing_market', { LIVE_LANE_SERVE: 'on' }, { product_id: 'sig_anua' }],
    ['assumed_market', { LIVE_LANE_SERVE: 'on' }, { product_id: 'sig_anua', market: 'US', market_assumed: true }],
    ['live_disabled_off', { LIVE_LANE_SERVE: 'off' }, { product_id: 'sig_anua', market: 'US' }],
    ['live_stopped', { LIVE_LANE_SERVE: 'on', LIVE_LANE_STOP: '1' }, { product_id: 'sig_anua', market: 'US' }],
  ]) {
    const cat = makeFakeCatalog([makeCatalogProduct(SELLER_B_HOST, '700003')]);
    const j = makeFakeJudge();
    const l = makeLane({ catalog: cat, judge: j, env, now: c.now });
    const res = await onDoor(() => makeGetOffers({
      now: c.now,
      fetchOffers: async () => ({
        offers: [{
          offer_id: 'of_stale',
          merchant_id: 'm_a',
          merchant_domain: SELLER_A_HOST,
          price: 18,
          currency: 'USD',
          in_stock: false,
          availability: 'out_of_stock',
          url: `https://${SELLER_A_HOST}/products/anua`,
          source: { title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g', brand: 'Anua', variant_title: '40g' },
        }],
        product_group_id: 'pg_anua',
      }),
      liveLane: l,
    })(params), { door: 'mcp', synthetic: false, startedAtMs: c.now() });

    assert.equal(cat.calls.length, 0, `${label}: catalog must not run`);
    assert.equal(j.calls.length, 0, `${label}: judge must not run`);
    assert.equal(res.signals[0].value.in_stock, false, `${label}: stale/OOS restriction preserved`);
  }
});

// --- 4. Same-item (get_offers) vs alternative-product (get_alternatives) routing -----------------------------

test('same-item routing (get_offers) and alternative-product routing (get_alternatives) stay strictly separated', async () => {
  // Same-item route: resolves exact requested product across sellers (never returns a different brand/substitute).
  const catalog = makeFakeCatalog([
    makeCatalogProduct(SELLER_B_HOST, '800001', {
      title: 'The Face Shop Rice Water Bright Cleansing Foam 150ml',
      brand: 'THE FACE SHOP',
      variantTitle: '150 mL',
      priceMinor: 1200,
    }),
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge });
  const getOffers = makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({
      offers: [{
        offer_id: 'of_tfs_stale',
        merchant_id: 'm_tfs',
        merchant_domain: SELLER_A_HOST,
        price: 11.5,
        currency: 'USD',
        requires_live_verification: { reason: 'price_stale', lookup_variant_id: '100' },
        url: `https://${SELLER_A_HOST}/products/rice-water-foam`,
        source: { title: 'The Face Shop Rice Water Bright Cleansing Foam 150ml', brand: 'THE FACE SHOP', variant_title: '150 mL' },
      }],
      product_group_id: 'pg_tfs',
    }),
    readOffersLive: makeLiveVerifier({
      [SELLER_A_HOST]: { status: 'skipped' },
      [SELLER_B_HOST]: { status: 'verified', price: 12.0, in_stock: true },
    }),
    liveLane: lane,
  });

  // Alternative-product route: reads approved RelGraph edges only; never calls live seller discovery.
  const graphCalls = [];
  const getAlternatives = makeGetAlternatives({
    isEnabled: () => true,
    listApprovedRelationshipEdgesForAnchor: async (anchorRefs, opts) => {
      graphCalls.push({ anchorRefs, opts });
      return [{
        edge_id: 'edge_1',
        anchor_ref: 'product:sig_2daf021a6ecd5b68756062f43d37c780',
        candidate_ref: 'product:sig_ceecc8d967c654d7c294bfe02082c4ef',
        relation_type: 'similar',
        review_status: 'approved',
        confidence: 0.92,
        evidence_grade: 'A',
        candidate_snapshot: {
          brand: 'SKIN1004',
          title: 'Tone Brightening Cleansing Gel Foam',
          price: 14.0,
          currency: 'USD',
        },
        source_refs: [{ type: 'on_page', url: 'https://www.skin1004.com/products/tone-brightening-cleansing-gel-foam' }],
      }];
    },
  });

  const sameItemRes = await onDoor(() => getOffers({ product_id: 'sig_2daf021a6ecd5b68756062f43d37c780', market: 'US' }));
  const altRes = await getAlternatives({ product_id: 'sig_2daf021a6ecd5b68756062f43d37c780', market: 'US' });

  // Same-item route returns verified US seller for THE FACE SHOP exact item.
  assert.equal(sameItemRes.signals.length, 1);
  assert.equal(sameItemRes.signals[0].value.merchant_domain, SELLER_B_HOST);
  assert.equal(sameItemRes.signals[0].value.merchant_price_verified, true);
  assert.equal(graphCalls.length, 1, 'get_offers did not query RelGraph; only get_alternatives did');

  // Alternative route returns approved RelGraph substitute (SKIN1004) without invoking live catalog lane.
  assert.equal(catalog.calls.length, 1, 'get_alternatives did not invoke live catalog lane');
  assert.equal(altRes.signals.length, 1);
  assert.equal(altRes.signals[0].signal_type, 'alternative');
  assert.equal(altRes.signals[0].value.relation, 'similar');
  assert.equal(altRes.signals[0].value.related.brand, 'SKIN1004');
  assert.equal(altRes.signals[0].value.related.title, 'Tone Brightening Cleansing Gel Foam');
});

test('anchorFromFallbackOffers strips foreign-currency price while retaining same-currency price', () => {
  const foreign = anchorFromFallbackOffers([{
    price: 38,
    currency: 'SGD',
    url: 'https://sg.invalid/products/toner',
    source: { title: 'COSRX Propolis Synergy Toner', brand: 'COSRX' },
  }], { productId: 'sig_1', marketCurrency: 'USD' });
  assert.equal(foreign.title, 'COSRX Propolis Synergy Toner');
  assert.equal(foreign.price, null);
  assert.equal(foreign.currency, null);

  const domestic = anchorFromFallbackOffers([{
    price: 22,
    currency: 'USD',
    url: 'https://us.invalid/products/toner',
    source: { title: 'COSRX Propolis Synergy Toner', brand: 'COSRX' },
  }], { productId: 'sig_1', marketCurrency: 'USD' });
  assert.equal(domestic.price, 22);
  assert.equal(domestic.currency, 'USD');
});

test('main route: offerless catalog product resolves identity directly via resolveProductAnchor and discovers live US brand store', async () => {
  const logger = captureLogger();
  const brandHost = 'anua.invalid';
  const catalog = makeFakeCatalog([
    makeCatalogProduct(brandHost, '910001', { priceMinor: 1900, gtin: '08809640732512' }),
  ]);
  const judge = makeFakeJudge();
  const lane = makeLane({ catalog, judge, logger });

  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    // Backend offers.resolve returns ZERO local offers at all (no cached US offer).
    fetchOffers: async () => ({ offers: [], product_group_id: null }),
    resolveProductAnchor: async ({ productId }) => ({
      pivota_signature_id: productId,
      title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
      brand: 'Anua',
      canonical_url: `https://${brandHost}/products/anua-rice-enzyme-powder`,
      product_payload: { gtin: '08809640732512' },
    }),
    readOffersLive: makeLiveVerifier({
      [brandHost]: { status: 'verified', price: 19.0, currency: 'USD', in_stock: true },
    }),
    liveLane: lane,
  })({ product_id: 'sig_1f4b91e5c555df0bef1e79922f015629', market: 'US' }));

  assert.equal(catalog.calls.length, 1);
  assert.equal(judge.calls.length, 1);
  assert.equal(judge.calls[0].body.anchor.price, null, 'identity-only anchor carries no stale price');
  assert.equal(judge.calls[0].body.candidates[0].host, brandHost, 'offerless brand store is NOT excluded');
  assert.equal(out.signals.length, 1);
  assert.equal(out.signals[0].value.merchant_domain, brandHost);
  assert.equal(out.signals[0].value.merchant_price_verified, true);
  assert.equal(out.best_offer.value.merchant_domain, brandHost);
  const serveLog = logger.lines.find((l) => l.fields.event === 'get_offers_live_lane_serve');
  assert.equal(serveLog.fields.anchor_source, 'catalog_identity');

  // Suppressed catalog product fails closed: never triggers live catalog search.
  const supCat = makeFakeCatalog([makeCatalogProduct(brandHost, '910002')]);
  const supLane = makeLane({ catalog: supCat, judge: makeFakeJudge() });
  const supOut = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [], product_group_id: null }),
    resolveProductAnchor: async () => ({
      pivota_signature_id: 'sig_suppressed',
      title: 'Suppressed Item',
      brand: 'Anua',
      suppression_reason: 'expired_lot',
    }),
    liveLane: supLane,
  })({ product_id: 'sig_suppressed', market: 'US' }));
  assert.equal(supCat.calls.length, 0);
  assert.equal(supOut.signals.length, 0);
});

test('server.js main route wires resolveProductAnchor onto makeGetOffers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const idx = src.indexOf('get_offers: makeGetOffers(');
  assert.ok(idx > 0);
  const snippet = src.slice(idx, idx + 5000);
  assert.match(snippet, /resolveProductAnchor:\s*resolveGetOffersProductAnchor/);
  assert.match(src, /resolveGetOffersProductAnchor\s*=\s*async[\s\S]{0,400}resolveCatalogProductRefFromPivotaSignature/);
});

test('offerless signature must independently prove the requested variant before supplier discovery', async () => {
  const host = 'anua.invalid';
  const url = 'https://anua.invalid/products/anua-rice-enzyme-powder';
  const productId = 'sig_1f4b91e5c555df0bef1e79922f015629';
  const cases = [
    ['matching', '910001', {}, true],
    ['GID', 'gid://shopify/ProductVariant/910001', {}, true],
    ['sibling', '910002', {}, false],
    ['verification omitted SKU', '910001', {}, true, { live_read: { status: 'verified' } }],
    ['verification swapped SKU', '910001', {}, true, { variant_id: 'gid://shopify/ProductVariant/910002' }],
    ['verification swapped seller', '910001', {}, true, { merchant_domain: 'different.invalid' }],
    ['missing', '910001', { canonical_url: url }, false],
    ['unbound request', '910001', { canonical_url: url, product_payload: { variants: [{ id: '910001' }] } }, false],
    ['ambiguous', '910001', { canonical_url: url + '?variant=910001&variant=910002' }, false],
    ['different signature', '910001', { pivota_signature_id: 'sig_222' }, false],
    ['Shopify alias', '910001', { shopify_variant_id: '910002' }, false],
    ['snapshot alias', '910001', { product_payload: { seed_data: { snapshot: { shopify_variant_id: '910002' } } } }, false],
    ['other seller', '910001', { destination_url: 'https://other.example/products/serum' }, false],
    ['other page', '910001', { destination_url: url + '-mini?variant=910001' }, false],
    ['conflicting destination', '910001', { destination_url: url + '?variant=910002' }, false],
    ['conflicting alias', '910001', { pivota_canonical_url: url + '?variant=910002' }, false],
    ['conflicting seed', '910001', { product_payload: { seed_data: { variant_id: '910002' } } }, false],
    ['suppressed', '910001', { suppressed_at: '2026-10-01' }, false],
    ['ineligible', '910001', { signature_serving_eligible: false }, false],
  ];
  for (const [label, requested, extra, allowed, substitution] of cases) {
    const catalog = makeFakeCatalog([makeCatalogProduct(host, '910001', { gtin: '08809640732512' })]);
    const judge = makeFakeJudge();
    const out = await onDoor(() => makeGetOffers({
      variantIdEnabled: true, now: clock().now,
      fetchOffers: async () => ({ offers: [], product_group_id: null }),
      resolveProductAnchor: async () => ({
        pivota_signature_id: productId, title: 'Anua Rice Enzyme Brightening Cleansing Powder 40g',
        brand: 'Anua', canonical_url: url + '?variant=910001',
        product_payload: { gtin: '08809640732512' }, ...extra,
      }),
      readOffersLive: async list => {
        const read = makeLiveVerifier({ [host]: { status: 'verified', currency: 'USD', price: 19, in_stock: true } });
        const result = await read(list);
        if (result.offers.length) result.offers[0].live_read.variant_id = '910001';
        if (substitution && result.offers.length) Object.assign(result.offers[0], substitution);
        return result;
      },
      liveLane: makeLane({ catalog, judge }),
    })({ product_id: productId, variant_id: requested, market: 'US' }));
    assert.equal(catalog.calls.length, Number(allowed), label);
    assert.equal(judge.calls.length, Number(allowed), label);
    assert.equal(out.signals.length, Number(allowed && !substitution), label);
    if (allowed && !substitution) assert.equal(out.signals[0].value.variant_id, 'gid://shopify/ProductVariant/910001');
  }
});

for (const [title,requested,actual,admit] of [
 ['Tint Pink','Pink','Pink',1],['Tint Pink','Pink','Red',0],
 ['唇彩','粉色','红色',0],['Serum 40ml','40ml','10ml',0],['Serum 40ml','40ml','40ml',1],
]) test([title,requested,actual].join(' / '),async()=>{
  const p=makeCatalogProduct(SELLER_B_HOST,'910005',{title,variantTitle:actual});
  const catalog=makeFakeCatalog([p]), judge=makeFakeJudge();
  const local={offer_id:'of_a',merchant_id:'m_a',merchant_domain:SELLER_A_HOST,price:20,currency:'USD',
    requires_live_verification:{reason:'price_stale',lookup_variant_id:'100001'},
    url:'https://'+SELLER_A_HOST+'/products/item',source:{title,brand:'Anua',variant_title:requested},
    execution_spec:{merchant_domain:SELLER_A_HOST,variant_id:'100001'}};
  const result=await onDoor(()=>makeGetOffers({now:clock().now,fetchOffers:async()=>({offers:[local],product_group_id:'pg_neg'}),
    readOffersLive:makeLiveVerifier({[SELLER_A_HOST]:{status:'skipped'},[SELLER_B_HOST]:{status:'verified',currency:'USD',price:19,in_stock:true}}),
    liveLane:makeLane({catalog,judge})})({product_id:'sig_neg',market:'US'}));
  assert.equal(judge.calls.length, admit);
  assert.equal(result.signals.length,admit);
});
