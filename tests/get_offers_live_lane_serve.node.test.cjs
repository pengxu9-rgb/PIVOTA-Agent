'use strict';

// Tests for get_offers live-lane opt-in serve mode (LIVE_LANE_SERVE=on and LIVE_LANE_SERVE_AGENT_IDS).
// Covers default-off/shadow invariance, per-agent canary allowlisting, auth/sandbox/stop guards,
// anchor resolution (stored, partner {brand,title,variant_title}, partner product_url), unsampled
// synchronous execution, budget clamping/timeouts, judge confirmed-only filtering, seller dedupe,
// honest offer mapping + optional live verification, best_offer/best_price preservation, metadata.live_lane,
// subject_resolution.live_resolved, fail-open behavior, and non-PII logging.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const liveLane = require('../src/services/liveLane/getOffersLiveLane');
const anchorMod = require('../src/services/liveLane/getOffersAnchor');
const { runOnPartnerDoor, partnerDoorCall } = require('../src/services/liveLane/partnerDoorScope');
const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');
const { offersToSignals } = require('../src/agentSignals/offerToSignal');

const {
  createGetOffersLiveLane,
  readMode,
  serveAgentIds,
  servedAgentIdOf,
  serveBudgetMs,
  confirmedIndicesOf,
  mapConfirmedOffer,
  resetModeWarningsForTest,
  resetServeAgentIdsForTest,
  SERVE_OFFER_NOTE,
} = liveLane;

const AGENT_A = 'agent_0123456789abcdef';
const AGENT_B = 'agent_fedcba9876543210';
const TITLE = 'AeroPress Clear Coffee Press';
const BRAND = 'AeroPress';
const SERVED_HOST = 'served-store.invalid';
const COMP_HOST_A = 'comp-a.invalid';
const COMP_HOST_B = 'comp-b.invalid';

const keepLoopAlive = setInterval(() => {}, 1 << 30);
test.after(() => clearInterval(keepLoopAlive));
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 10; i += 1) await flush(); };

function captureLogger() {
  const lines = [];
  return {
    lines,
    info: (fields, msg) => lines.push({ level: 'info', fields, msg }),
    warn: (fields, msg) => lines.push({ level: 'warn', fields, msg }),
    error: (fields, msg) => lines.push({ level: 'error', fields, msg }),
  };
}

function clock(start = 1_800_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function storedOffers(extra = []) {
  return [
    {
      offer_id: 'of_stored_1',
      merchant_id: 'm_served',
      merchant_name: 'Served Store',
      price: 49.95,
      currency: 'USD',
      availability: 'in_stock',
      in_stock: true,
      merchant_price_verified: true,
      stock_verified: true,
      url: `https://${SERVED_HOST}/products/aeropress-clear`,
      source: { title: TITLE, brand: BRAND, variant_id: '111' },
    },
    ...extra,
  ];
}

function catalogProduct(seller, variantId = '9001', {
  priceMinor = 3995,
  currency = 'USD',
  title = TITLE,
  brand = BRAND,
  variantTitle = 'Clear',
  storefront = seller,
  available = true,
  querySuffix = '?shcgid=cg_123&shclid=cl_456',
} = {}) {
  return {
    id: `gid://shopify/Product/${seller}-${variantId}`,
    title,
    vendor: brand,
    brand,
    url: `https://${storefront}/products/aeropress-clear-coffee-press`,
    variants: [
      {
        id: `gid://shopify/ProductVariant/${variantId}`,
        title: variantTitle,
        price: { amount: priceMinor, currency },
        url: `https://${storefront}/products/aeropress-clear-coffee-press${querySuffix}`,
        checkout_url: `https://${storefront}/cart/${variantId}:1`,
        seller: { domain: seller },
        availability: { available },
      },
    ],
  };
}

function makeFakeCatalog(products = [catalogProduct(COMP_HOST_A, '9001')], handler) {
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

function makeFakeJudge(respond) {
  const calls = [];
  return {
    calls,
    configured: () => true,
    judge: async (body, opts) => {
      calls.push({ body, opts });
      if (respond) return respond(body, opts);
      return {
        reason: 'ok',
        http_status: 200,
        payload: {
          judge_version: 'v1',
          mode: 'live',
          deadline_hit: false,
          results: body.candidates.map((_, index) => ({ index, verdict: 'confirmed', reasons: ['rules:text'] })),
        },
      };
    },
  };
}

function onDoor(fn, call = { door: 'mcp', synthetic: false, startedAtMs: 1_800_000_000_000 }) {
  return runOnPartnerDoor(call, fn);
}

// --- mode & allowlist controls -------------------------------------------------------------------------------

test('readMode: off default, shadow, on (case-insensitive), unknown warns once and returns off', () => {
  resetModeWarningsForTest();
  assert.equal(readMode({}), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'off' }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: ' SHADOW ' }), 'shadow');
  assert.equal(readMode({ LIVE_LANE_SERVE: ' On ' }), 'on');
  const warnings = [];
  assert.equal(readMode({ LIVE_LANE_SERVE: 'enforce' }, { warn: (f, m) => warnings.push({ f, m }) }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'enforce' }, { warn: (f, m) => warnings.push({ f, m }) }), 'off');
  assert.equal(warnings.length, 1);
});

test('serveBudgetMs: default 5000, clamped 500..5000', () => {
  assert.equal(serveBudgetMs({}), 5000);
  assert.equal(serveBudgetMs({ LIVE_LANE_SERVE_BUDGET_MS: '100' }), 500);
  assert.equal(serveBudgetMs({ LIVE_LANE_SERVE_BUDGET_MS: '500' }), 500);
  assert.equal(serveBudgetMs({ LIVE_LANE_SERVE_BUDGET_MS: '2500' }), 2500);
  assert.equal(serveBudgetMs({ LIVE_LANE_SERVE_BUDGET_MS: '9999' }), 5000);
  for (const bad of ['', 'abc', '-50', '12.5']) assert.equal(serveBudgetMs({ LIVE_LANE_SERVE_BUDGET_MS: bad }), 5000, bad);
});

test('serveAgentIds: parses valid agent_[0-9a-f]{8,64} CSV and warns once per invalid raw value', () => {
  resetServeAgentIdsForTest();
  const warnings = [];
  const warn = (f, m) => warnings.push({ f, m });
  const raw = ` ${AGENT_A}, bad_id, agent_SHORT, ${AGENT_B}, agent_UPPERCASE1234 `;
  const ids = serveAgentIds({ LIVE_LANE_SERVE_AGENT_IDS: raw }, { warn });
  assert.equal(ids.has(AGENT_A), true);
  assert.equal(ids.has(AGENT_B), true);
  assert.equal(ids.size, 2);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].f.event, 'get_offers_live_lane_serve_agent_ids_ignored');
  assert.equal(warnings[0].f.ignored, 3);
  assert.equal(warnings[0].f.kept, 2);
  // Same raw string does not warn again.
  serveAgentIds({ LIVE_LANE_SERVE_AGENT_IDS: raw }, { warn });
  assert.equal(warnings.length, 1);
});

test('servedAgentIdOf: verifies api_key and mcp_oauth hostedAgentId; rejects degraded/replayed/ambiguous/synthetic/emergency_fallback', () => {
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A }), AGENT_A);
  assert.equal(servedAgentIdOf({ auth_mode: 'mcp_oauth', agent_id: null, hostedAgentId: () => AGENT_A }), AGENT_A);
  assert.equal(servedAgentIdOf({ auth_mode: 'mcp_oauth', agent_id: null, hostedAgentId: () => { throw new Error('x'); } }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'mcp_oauth', agent_id: AGENT_A }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: 'not_an_agent' }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A, auth_degraded: true }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A, auth_replayed: true }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A, ambiguous_credentials: true }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A, synthetic: true }), null);
  assert.equal(servedAgentIdOf({ auth_mode: 'api_key', agent_id: AGENT_A, introspect_auth_source: 'emergency_fallback' }), null);
  assert.equal(servedAgentIdOf(null), null);
  assert.equal(servedAgentIdOf({ headers: { 'x-agent-id': AGENT_A } }), null);
});

// --- default-off & shadow invariance -------------------------------------------------------------------------

test('default-off and shadow remain byte-identical with no metadata.live_lane', async () => {
  const fetchOffers = async () => ({ offers: storedOffers(), product_group_id: 'pg_1' });
  const base = await makeGetOffers({ now: () => 1_800_000_000_000, fetchOffers })({ product_id: 'sig_abc', market: 'US' });
  for (const env of [{}, { LIVE_LANE_SERVE: 'off' }, { LIVE_LANE_SERVE: 'shadow', LIVE_LANE_SAMPLE: '1' }]) {
    const catalog = makeFakeCatalog();
    const judge = makeFakeJudge();
    const lane = createGetOffersLiveLane({
      env,
      catalogLane: catalog,
      judge,
      doorCall: partnerDoorCall,
      hasInvokeContext: () => true,
      invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
      random: () => 0,
      logger: captureLogger(),
    });
    const got = await onDoor(() => makeGetOffers({ now: () => 1_800_000_000_000, fetchOffers, liveLane: lane })({ product_id: 'sig_abc', market: 'US' }));
    assert.equal(JSON.stringify(got), JSON.stringify(base));
    assert.equal('live_lane' in got.metadata, false);
    await settle();
    assert.equal(catalog.calls.length, env.LIVE_LANE_SERVE === 'shadow' ? 1 : 0);
  }
});

// --- per-agent canary allowlisting & auth guards -------------------------------------------------------------

test('LIVE_LANE_SERVE_AGENT_IDS enables serve mode for listed agent even while LIVE_LANE_SERVE is off or shadow', async () => {
  for (const globalMode of ['off', 'shadow']) {
    const catalog = makeFakeCatalog([catalogProduct(COMP_HOST_A, '9001')]);
    const judge = makeFakeJudge();
    const env = { LIVE_LANE_SERVE: globalMode, LIVE_LANE_SERVE_AGENT_IDS: AGENT_A, LIVE_LANE_SAMPLE: '1000' };
    let currentCtx = { auth_mode: 'api_key', agent_id: AGENT_A };
    const lane = createGetOffersLiveLane({
      env,
      catalogLane: catalog,
      judge,
      doorCall: partnerDoorCall,
      hasInvokeContext: () => Boolean(currentCtx),
      invokeContext: () => currentCtx,
      random: () => 0.999, // proves unsampled in serve mode!
      now: clock().now,
      logger: captureLogger(),
    });
    const getOffers = makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: storedOffers(), product_group_id: 'pg_1' }),
      liveLane: lane,
    });

    // Listed agent gets serve mode, unsampled, synchronously.
    const served = await onDoor(() => getOffers({ product_id: 'sig_abc', market: 'US' }));
    assert.equal(catalog.calls.length, 1);
    assert.equal(judge.calls.length, 1);
    assert.deepEqual(served.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' });
    assert.equal(served.metadata.offer_count, 2);
    assert.equal(served.signals.length, 2);

    // Unlisted agent with spoofed header-like fields stays on globalMode (no serve!).
    currentCtx = { auth_mode: 'api_key', agent_id: AGENT_B, headers: { 'x-agent-id': AGENT_A } };
    const unlisted = await onDoor(() => getOffers({ product_id: 'sig_abc', market: 'US', agent_id: AGENT_A }));
    assert.equal('live_lane' in unlisted.metadata, false);
    assert.equal(unlisted.signals.length, 1);
    assert.equal(catalog.calls.length, 1, 'unlisted caller did not trigger serve search');

    // Hosted OAuth agent resolved through hostedAgentId also works.
    currentCtx = { auth_mode: 'mcp_oauth', agent_id: null, hostedAgentId: () => AGENT_A };
    const oauthServed = await onDoor(() => getOffers({ product_id: 'sig_abc', market: 'US' }), { door: 'ucp', synthetic: false, startedAtMs: 1_800_000_000_000 });
    assert.deepEqual(oauthServed.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' });
    assert.equal(catalog.calls.length, 2);
  }
});

test('serve mode is disabled for auth_degraded, auth_replayed, ambiguous_credentials, synthetic, missing context, LIVE_LANE_STOP, and sandbox', async () => {
  const cases = [
    ['auth_degraded', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A, auth_degraded: true }, { door: 'mcp', synthetic: false }],
    ['auth_replayed', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A, auth_replayed: true }, { door: 'mcp', synthetic: false }],
    ['ambiguous_credentials', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A, ambiguous_credentials: true }, { door: 'mcp', synthetic: false }],
    ['emergency_fallback', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A, introspect_auth_source: 'emergency_fallback' }, { door: 'mcp', synthetic: false }],
    ['ctx_synthetic', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A, synthetic: true }, { door: 'mcp', synthetic: false }],
    ['door_synthetic', { LIVE_LANE_SERVE: 'on' }, { auth_mode: 'api_key', agent_id: AGENT_A }, { door: 'mcp', synthetic: true }],
    ['missing_ctx', { LIVE_LANE_SERVE: 'on' }, null, { door: 'mcp', synthetic: false }],
    ['allowlist_degraded', { LIVE_LANE_SERVE_AGENT_IDS: AGENT_A }, { auth_mode: 'api_key', agent_id: AGENT_A, auth_degraded: true }, { door: 'mcp', synthetic: false }],
    ['LIVE_LANE_STOP', { LIVE_LANE_SERVE: 'on', LIVE_LANE_STOP: '1' }, { auth_mode: 'api_key', agent_id: AGENT_A }, { door: 'mcp', synthetic: false }],
    ['sandbox', { LIVE_LANE_SERVE: 'on', PIVOTA_ENV: 'sandbox' }, { auth_mode: 'api_key', agent_id: AGENT_A }, { door: 'mcp', synthetic: false }],
    ['allowlist_sandbox', { LIVE_LANE_SERVE_AGENT_IDS: AGENT_A, PIVOTA_ENV: 'sandbox' }, { auth_mode: 'api_key', agent_id: AGENT_A }, { door: 'mcp', synthetic: false }],
  ];
  for (const [label, env, ctx, door] of cases) {
    const catalog = makeFakeCatalog();
    const judge = makeFakeJudge();
    const lane = createGetOffersLiveLane({
      env,
      catalogLane: catalog,
      judge,
      doorCall: partnerDoorCall,
      hasInvokeContext: () => Boolean(ctx),
      invokeContext: () => ctx,
      logger: captureLogger(),
    });
    const out = await onDoor(() => makeGetOffers({
      now: clock().now,
      fetchOffers: async () => ({ offers: storedOffers(), product_group_id: 'pg_1' }),
      liveLane: lane,
    })({ product_id: 'sig_abc', market: 'US' }), door);
    assert.equal('live_lane' in out.metadata, false, label);
    assert.equal(catalog.calls.length, 0, label);
    assert.equal(judge.calls.length, 0, label);
  }
});

test('serve mode skips non-partner doors, assumed markets, missing market, unavailable and ambiguous partner inputs', async () => {
  const catalog = makeFakeCatalog();
  const judge = makeFakeJudge();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    logger: captureLogger(),
  });
  const getOffers = makeGetOffers({
    now: clock().now,
    partnerInputEnabled: () => true,
    fetchOffers: async (args) => {
      if (args.gtin === '4006381333931') return { offers: [], subject_resolution: { by: 'gtin', status: 'unavailable' } };
      if (args.product_url) return { offers: [], subject_resolution: { by: 'product_url', status: 'ambiguous' } };
      return { offers: storedOffers(), product_group_id: 'pg_1' };
    },
    liveLane: lane,
  });

  // Outside partner door
  const pub = await getOffers({ product_id: 'sig_abc', market: 'US' });
  assert.equal('live_lane' in pub.metadata, false);
  // Assumed market
  const assumed = await onDoor(() => getOffers({ product_id: 'sig_abc', market: 'US', market_assumed: true }));
  assert.equal('live_lane' in assumed.metadata, false);
  // Missing market
  const noMarket = await onDoor(() => getOffers({ product_id: 'sig_abc' }));
  assert.equal('live_lane' in noMarket.metadata, false);
  // Unavailable partner lookup
  const unavail = await onDoor(() => getOffers({ gtin: '4006381333931', market: 'US' }));
  assert.equal('live_lane' in unavail.metadata, false);
  // Ambiguous partner lookup
  const ambig = await onDoor(() => getOffers({ product_url: 'https://brand.invalid/products/x', market: 'US' }));
  assert.equal('live_lane' in ambig.metadata, false);
  assert.equal(catalog.calls.length, 0);
  assert.equal(judge.calls.length, 0);
});

// --- partner anchor resolution ({brand, title, variant_title} and product_url) -------------------------------

test('productSlugWordsFromUrl and anchorFromPartnerInput derive clean scrubbed words and strip query/hash tokens', () => {
  assert.equal(
    anchorMod.productSlugWordsFromUrl('https://aeropress.invalid/en-us/collections/coffee/products/aeropress-clear-coffee-press.json?utm_source=fb&token=secret123#reviews'),
    'aeropress clear coffee press',
  );
  assert.equal(anchorMod.productSlugWordsFromUrl('https://brand.invalid/products/1234567890123'), null);
  assert.equal(anchorMod.productSlugWordsFromUrl('https://brand.invalid/products/abcdef0123456789'), null);
  assert.equal(anchorMod.productSlugWordsFromUrl('https://brand.invalid/'), null);

  const a = anchorMod.anchorFromPartnerInput({
    partnerText: { brand: 'AeroPress', variant_title: 'Clear' },
    partnerUrl: 'https://www.aeropress.invalid/products/aeropress-clear-coffee-press?email=jane@example.invalid&session=xyz999',
  });
  assert.equal(a.source, 'partner_input');
  assert.equal(a.brand, 'AeroPress');
  assert.equal(a.variant_title, 'Clear');
  assert.equal(a.title, 'aeropress clear coffee press');
  assert.equal(a.host, 'aeropress.invalid');
  assert.equal(a.url, 'https://www.aeropress.invalid/products/aeropress-clear-coffee-press');
});

test('unresolved partner product_url derives scrubbed query & anchor URL, does NOT drop brand host when offers empty, and sets live_resolved: true', async () => {
  const catalog = makeFakeCatalog([catalogProduct('aeropress.invalid', '7701')]);
  const judge = makeFakeJudge();
  const logger = captureLogger();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger,
  });
  const getOffers = makeGetOffers({
    now: clock().now,
    partnerInputEnabled: () => true,
    fetchOffers: async () => ({
      offers: [],
      product_group_id: null,
      subject_resolution: { by: 'product_url', status: 'unresolved' },
      partner_anchor: { product_url: 'https://aeropress.invalid/products/aeropress-clear-coffee-press?token=supersecret99&email=jane@example.invalid' },
    }),
    liveLane: lane,
  });

  const out = await onDoor(() => getOffers({
    product_url: 'https://aeropress.invalid/products/aeropress-clear-coffee-press?token=supersecret99&email=jane@example.invalid',
    market: 'US',
  }));
  assert.equal(catalog.calls.length, 1);
  assert.equal(catalog.calls[0].query, 'aeropress clear coffee press');
  assert.equal(judge.calls[0].body.anchor.source, 'partner_input');
  assert.equal(judge.calls[0].body.anchor.url, 'https://aeropress.invalid/products/aeropress-clear-coffee-press');
  assert.equal(JSON.stringify(judge.calls[0].body).includes('supersecret99'), false);
  assert.equal(JSON.stringify(judge.calls[0].body).includes('jane@example.invalid'), false);
  assert.equal(out.metadata.offer_count, 1);
  assert.equal(out.signals.length, 1);
  assert.equal(out.metadata.reason, undefined);
  assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 1, status: 'served' });
  assert.deepEqual(out.metadata.subject_resolution, { by: 'product_url', status: 'unresolved', live_resolved: true });
});

test('unresolved partner {brand, title, variant_title} scrubs PII before judge and catalog search', async () => {
  const catalog = makeFakeCatalog([catalogProduct(COMP_HOST_A, '8801')]);
  const judge = makeFakeJudge();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const getOffers = makeGetOffers({
    now: clock().now,
    partnerInputEnabled: () => true,
    fetchOffers: async () => ({
      offers: [],
      product_group_id: null,
      subject_resolution: { by: 'product', status: 'unresolved' },
      partner_anchor: { product: { brand: 'AeroPress', title: 'AeroPress Clear jane@example.invalid 415 555 2671', variant_title: 'Clear' } },
    }),
    liveLane: lane,
  });

  const out = await onDoor(() => getOffers({
    product: { brand: 'AeroPress', title: 'AeroPress Clear jane@example.invalid 415 555 2671', variant_title: 'Clear' },
    market: 'US',
  }));
  assert.equal(catalog.calls.length, 1);
  assert.equal(catalog.calls[0].query.includes('jane@example.invalid'), false);
  assert.equal(catalog.calls[0].query.includes('2671'), false);
  assert.equal(judge.calls[0].body.anchor.title.includes('jane@example.invalid'), false);
  assert.equal(judge.calls[0].body.anchor.title.includes('2671'), false);
  assert.equal(out.metadata.subject_resolution.live_resolved, true);
  assert.equal(out.metadata.subject_resolution.status, 'unresolved');
});

test('unresolved partner product_url with redacted phone in slug nulls anchor url/host', async () => {
  const catalog = makeFakeCatalog([catalogProduct(COMP_HOST_A, '8802')]);
  const judge = makeFakeJudge();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  await onDoor(() => lane.serve({
    partnerAnchor: true,
    partnerProductUrl: 'https://brand.invalid/products/aeropress-clear-415-555-2671',
    market: 'US',
    marketCurrency: 'USD',
    servedOffers: [],
    startedAtMs: clock().now(),
  }));
  assert.equal(judge.calls.length, 1);
  assert.equal(judge.calls[0].body.anchor.url, null);
  assert.equal(judge.calls[0].body.anchor.host, null);
  assert.equal(judge.calls[0].body.anchor.title.includes('2671'), false);
});

// --- judge confirmed-only filtering, seller dedupe, currency filter ------------------------------------------

test('confirmedIndicesOf admits ONLY confirmed non-duplicate valid indices', () => {
  const payload = {
    results: [
      { index: 0, verdict: 'confirmed' },
      { index: 1, verdict: 'likely' },
      { index: 2, verdict: 'not_shown' },
      { index: 3, verdict: 'confirmed' },
      { index: 3, verdict: 'not_shown' }, // duplicate invalidates index 3
      { index: 4, verdict: 'confirmed' },
      { index: 99, verdict: 'confirmed' },
      { index: -1, verdict: 'confirmed' },
    ],
  };
  assert.deepEqual([...confirmedIndicesOf(payload, 5)].sort(), [0, 4]);
});

test('dedupe drops already-served hosts, currency mismatch is dropped, only confirmed offers admitted', async () => {
  const products = [
    catalogProduct('served-alias.myshopify.invalid', '1001', { storefront: SERVED_HOST }), // already served by storefront URL
    catalogProduct(COMP_HOST_A, '9001', { priceMinor: 3995, currency: 'USD' }), // confirmed -> admitted
    catalogProduct(COMP_HOST_B, '9002', { priceMinor: 3500, currency: 'USD' }), // likely -> dropped
    catalogProduct('comp-c.invalid', '9003', { priceMinor: 2900, currency: 'EUR' }), // wrong currency -> dropped
  ];
  const catalog = makeFakeCatalog(products);
  const judge = makeFakeJudge((body) => ({
    reason: 'ok',
    http_status: 200,
    payload: {
      results: body.candidates.map((c, index) => ({
        index,
        verdict: c.host === COMP_HOST_B ? 'likely' : 'confirmed',
      })),
    },
  }));
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on', LIVE_LANE_MAX_STORES: '3' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: storedOffers(), product_group_id: 'pg_1' }),
    liveLane: lane,
  })({ product_id: 'sig_abc', market: 'US' }));

  assert.equal(judge.calls[0].body.candidates.length, 3);
  assert.equal(out.metadata.live_lane.added_offers_count, 1);
  assert.equal(out.signals.length, 2);
  const added = out.signals[1].value;
  assert.equal(added.source, 'shopify_global_catalog');
  assert.equal(added.merchant_id, null);
  assert.equal(added.merchant_domain, COMP_HOST_A);
  assert.equal(added.variant_id, 'gid://shopify/ProductVariant/9001');
  assert.equal(added.shopify_variant_id, 'gid://shopify/ProductVariant/9001');
  assert.equal(added.price, 39.95);
  assert.equal(added.catalog_list_price, 39.95);
  assert.equal(added.currency, 'USD');
  assert.equal(added.product_url, `https://${COMP_HOST_A}/products/aeropress-clear-coffee-press?shcgid=cg_123&shclid=cl_456`);
  assert.equal(added.merchant_price_verified, false);
  assert.equal(added.stock_verified, false);
  assert.equal(added.price_is_informational, true);
  assert.equal(added.live_quote_required, false);
  assert.equal(added.informational_note, SERVE_OFFER_NOTE);
});

// --- live verification & best_offer / best_price rules -------------------------------------------------------

test('readOffersLive verified upgrades offer to merchant_price_verified=true, stock_verified=true, price_is_informational=false', async () => {
  const catalog = makeFakeCatalog([catalogProduct(COMP_HOST_A, '9001', { priceMinor: 3995 })]);
  const judge = makeFakeJudge();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const readOffersLive = async (list) => ({
    offers: list.map((o) => (o.source === 'shopify_global_catalog'
      ? {
          ...o,
          price: 41.0,
          in_stock: true,
          merchant_price_verified: true,
          stock_verified: true,
          live_read: { status: 'verified', checked_at: '2026-12-29T00:00:00.000Z' },
        }
      : o)),
    stats: { verified: 1 },
  });
  const out = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: [], product_group_id: null, subject_resolution: { by: 'product', status: 'unresolved' }, partner_anchor: { product: { brand: BRAND, title: TITLE } } }),
    partnerInputEnabled: () => true,
    readOffersLive,
    liveLane: lane,
  })({ product: { brand: BRAND, title: TITLE }, market: 'US' }));

  assert.equal(out.signals.length, 1);
  const v = out.signals[0].value;
  assert.equal(v.merchant_price_verified, true);
  assert.equal(v.stock_verified, true);
  assert.equal(v.price_is_informational, false);
  assert.equal(v.price, 41.0);
  assert.equal(v.informational_note, undefined);
});

test('best_offer / best_price: cheaper informational unverified offer never displaces merchant_price_verified stored offer or creates best_price', () => {
  const verified = {
    offer_id: 'of_v1',
    merchant_id: 'm_verified',
    merchant_name: 'Verified Store',
    price: 59.99,
    currency: 'USD',
    in_stock: true,
    merchant_price_verified: true,
    stock_verified: false, // even when stock check failed, informational offer must not displace verified offer
    price_comparable: true,
    url: `https://${SERVED_HOST}/p`,
  };
  const liveUnverified = mapConfirmedOffer({
    offer: {
      url: `https://${COMP_HOST_A}/products/aeropress-clear`,
      variant_id: 'gid://shopify/ProductVariant/9001',
      title: TITLE,
      variant_title: 'Clear',
      price: 19.99,
      currency: 'USD',
      in_stock: true,
    },
    host: COMP_HOST_A,
    brand: BRAND,
  }, { marketCurrency: 'USD' });

  // Standard path (no fresh-price contract)
  const standard = offersToSignals([verified, liveUnverified], { productId: 'sig_1', limit: 10 });
  assert.equal(standard.best_offer.value.merchant_id, 'm_verified');

  // Fresh-price contract path with NO comparable stored offers
  const freshEmpty = offersToSignals([liveUnverified], { productId: 'sig_1', limit: 10, bestPriceOfferId: null });
  assert.equal(freshEmpty.best_offer, null);
  assert.equal(freshEmpty.best_price.offer_id, null);
});

// --- timeout, breaker open, judge failure, budget exhaustion fail-open & non-PII logging ---------------------

test('fail-open: breaker open, search error, judge 500, judge timeout, and budget exhaustion return base answer cleanly', async () => {
  const baseFetch = async () => ({ offers: storedOffers(), product_group_id: 'pg_1' });
  const cases = [
    ['breaker_open', makeFakeCatalog([], async () => ({ reason: 'breaker_open', sent: false })), makeFakeJudge(), 'search_failed'],
    ['judge_http_5xx', makeFakeCatalog(), makeFakeJudge(async () => ({ reason: 'judge_http_5xx', http_status: 500 })), 'judge_unavailable'],
    ['judge_timeout', makeFakeCatalog(), makeFakeJudge(async () => ({ reason: 'judge_timeout' })), 'budget_spent'],
    ['judge_throws', makeFakeCatalog(), makeFakeJudge(async () => { throw new Error('boom'); }), 'judge_unavailable'],
    ['search_throws', makeFakeCatalog([], async () => { throw new Error('boom'); }), makeFakeJudge(), 'search_failed'],
    ['no_confirmed', makeFakeCatalog(), makeFakeJudge((b) => ({ reason: 'ok', http_status: 200, payload: { results: b.candidates.map((_, index) => ({ index, verdict: 'not_shown' })) } })), 'no_confirmed'],
  ];
  for (const [label, catalog, judge, expectedStatus] of cases) {
    const logger = captureLogger();
    const lane = createGetOffersLiveLane({
      env: { LIVE_LANE_SERVE: 'on' },
      catalogLane: catalog,
      judge,
      doorCall: partnerDoorCall,
      hasInvokeContext: () => true,
      invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
      now: clock().now,
      logger,
    });
    const out = await onDoor(() => makeGetOffers({ now: clock().now, fetchOffers: baseFetch, liveLane: lane })({ product_id: 'sig_abc', market: 'US' }));
    assert.equal(out.signals.length, 1, label);
    assert.equal(out.metadata.offer_count, 1, label);
    assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 0, status: expectedStatus }, label);
    const logText = JSON.stringify(logger.lines);
    for (const secret of [TITLE, COMP_HOST_A, SERVED_HOST, '39.95', 'shcgid', 'shclid']) {
      assert.equal(logText.includes(secret), false, `${label} leaked ${secret}`);
    }
  }

  // Budget exhausted before search starts
  const c = clock();
  const slowLane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on', LIVE_LANE_SERVE_BUDGET_MS: '500' },
    catalogLane: makeFakeCatalog(),
    judge: makeFakeJudge(),
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: c.now,
    logger: captureLogger(),
  });
  const spent = await onDoor(
    () => makeGetOffers({ now: c.now, fetchOffers: baseFetch, liveLane: slowLane })({ product_id: 'sig_abc', market: 'US' }),
    { door: 'mcp', synthetic: false, startedAtMs: c.now() - 400 },
  );
  assert.deepEqual(spent.metadata.live_lane, { mode: 'serve', added_offers_count: 0, status: 'budget_spent' });
});

test('serve hard timeout returns base answer within bounded deadline when search hangs', async () => {
  const hangingCatalog = makeFakeCatalog([], () => new Promise(() => {}));
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on', LIVE_LANE_SERVE_BUDGET_MS: '500' },
    catalogLane: hangingCatalog,
    judge: makeFakeJudge(),
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    logger: captureLogger(),
  });
  const t0 = Date.now();
  const out = await onDoor(
    () => makeGetOffers({ fetchOffers: async () => ({ offers: storedOffers(), product_group_id: 'pg_1' }), liveLane: lane })({ product_id: 'sig_abc', market: 'US' }),
    { door: 'mcp', synthetic: false, startedAtMs: t0 },
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `expected bounded timeout, took ${elapsed}ms`);
  assert.deepEqual(out.metadata.live_lane, { mode: 'serve', added_offers_count: 0, status: 'budget_spent' });
  assert.equal(out.signals.length, 1);
});

test('room=0 skips live serve; retry memo prevents double search on same door call', async () => {
  const catalog = makeFakeCatalog([catalogProduct(COMP_HOST_A, '9001')]);
  const judge = makeFakeJudge();
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: catalog,
    judge,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const getOffers = makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: storedOffers(), product_group_id: 'pg_1' }),
    liveLane: lane,
  });

  // limit=1 and already 1 stored offer -> room === 0, no catalog call
  const full = await onDoor(() => getOffers({ product_id: 'sig_abc', market: 'US', limit: 1 }));
  assert.equal(catalog.calls.length, 0);
  assert.equal(full.signals.length, 1);

  // Two get_offers calls on same door call memo -> only one search
  await onDoor(async () => {
    const first = await getOffers({ product_id: 'sig_abc', market: 'US', limit: 5 });
    const second = await getOffers({ product_id: 'sig_abc', market: 'US', limit: 5 });
    assert.equal(first.metadata.live_lane.status, 'served');
    assert.equal(second.metadata.live_lane.status, 'skipped');
  });
  assert.equal(catalog.calls.length, 1);
});

test('ADR-009 and isolation checks: no sentinel external_seed merchant_id literal and globalCatalogServeDoor untouched', () => {
  const liveLaneSrc = fs.readFileSync(path.join(__dirname, '../src/services/liveLane/getOffersLiveLane.js'), 'utf8');
  assert.equal(/merchant_id\s*:\s*['"]external_seed['"]/.test(liveLaneSrc), false);
  const serveDoorSrc = fs.readFileSync(path.join(__dirname, '../mcp-server/src/globalCatalogServeDoor.js'), 'utf8');
  assert.equal(/(?:from|import)\s+['"][^'"]*(?:pg|db|redis|firestore|fs)/.test(serveDoorSrc), false);
});

test('never shows a $5 sibling price on a sold-out $199 variant across partner URLs, multi-variant candidates, or best_offer (#2917)', async () => {
  const multiVariantSameStore = {
    id: 'gid://shopify/Product/dryer-1',
    title: 'Pro Dryer',
    vendor: 'DryerCo',
    brand: 'DryerCo',
    url: 'https://dryer.invalid/products/pro-dryer',
    variants: [
      {
        id: 'gid://shopify/ProductVariant/199001',
        title: 'Full Dryer',
        price: { amount: 19900, currency: 'USD' },
        url: 'https://dryer.invalid/products/pro-dryer',
        checkout_url: 'https://dryer.invalid/cart/199001:1',
        seller: { domain: 'dryer.invalid' },
        availability: { available: false },
      },
      {
        id: 'gid://shopify/ProductVariant/5001',
        title: 'Replacement Cap',
        price: { amount: 500, currency: 'USD' },
        url: 'https://dryer.invalid/products/pro-dryer',
        checkout_url: 'https://dryer.invalid/cart/5001:1',
        seller: { domain: 'dryer.invalid' },
        availability: { available: true },
      },
    ],
  };

  // 1. Unresolved partner product_url with ?variant=199001 preserves anchor.variant_id, strips token, and drops $5 sibling 5001.
  const judge1 = makeFakeJudge();
  const lane1 = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: makeFakeCatalog([multiVariantSameStore]),
    judge: judge1,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const outUrl = await onDoor(() => makeGetOffers({
    now: clock().now,
    partnerInputEnabled: () => true,
    fetchOffers: async () => ({
      offers: [],
      product_group_id: null,
      subject_resolution: { by: 'product_url', status: 'unresolved' },
      partner_anchor: { product_url: 'https://dryer.invalid/products/pro-dryer?variant=199001&token=secret77' },
    }),
    liveLane: lane1,
  })({
    product_url: 'https://dryer.invalid/products/pro-dryer?variant=199001&token=secret77',
    market: 'US',
  }));

  assert.equal(judge1.calls.length, 1);
  assert.equal(judge1.calls[0].body.anchor.variant_id, '199001');
  assert.equal(JSON.stringify(judge1.calls[0].body).includes('secret77'), false);
  assert.equal(judge1.calls[0].body.candidates.length, 1);
  assert.equal(judge1.calls[0].body.candidates[0].variant_id, 'gid://shopify/ProductVariant/199001');
  assert.equal(outUrl.signals.length, 1);
  assert.equal(outUrl.signals[0].value.price, 199);
  assert.equal(outUrl.signals[0].value.availability, 'out_of_stock');

  // 2. Stored sold-out $199 variant never admits a cross-store $5 fractional sibling and never lets informational offers displace best_offer.
  const multiVariantOtherStore = {
    ...multiVariantSameStore,
    url: `https://${COMP_HOST_A}/products/pro-dryer`,
    variants: multiVariantSameStore.variants.map((v, i) => ({
      ...v,
      id: `gid://shopify/ProductVariant/${i === 0 ? '9199' : '9005'}`,
      url: `https://${COMP_HOST_A}/products/pro-dryer`,
      checkout_url: `https://${COMP_HOST_A}/cart/${i === 0 ? '9199' : '9005'}:1`,
      seller: { domain: COMP_HOST_A },
    })),
  };
  const judge2 = makeFakeJudge();
  const lane2 = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'on' },
    catalogLane: makeFakeCatalog([multiVariantOtherStore]),
    judge: judge2,
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    now: clock().now,
    logger: captureLogger(),
  });
  const soldOutStored = [{
    offer_id: 'of_soldout_199',
    merchant_id: 'm_served',
    merchant_name: 'Served Store',
    price: 199,
    currency: 'USD',
    availability: 'out_of_stock',
    in_stock: false,
    merchant_price_verified: true,
    stock_verified: true,
    url: `https://${SERVED_HOST}/products/pro-dryer`,
    source: { title: 'Pro Dryer', brand: 'DryerCo', variant_id: '199001', variant_title: 'Full Dryer' },
  }];
  const outStored = await onDoor(() => makeGetOffers({
    now: clock().now,
    fetchOffers: async () => ({ offers: soldOutStored, product_group_id: 'pg_dryer' }),
    liveLane: lane2,
  })({ product_id: 'sig_dryer', market: 'US' }));

  assert.equal(judge2.calls.length, 1);
  assert.deepEqual(
    judge2.calls[0].body.candidates.map((c) => c.price),
    [199],
  );
  assert.equal(outStored.best_offer.value.merchant_id, 'm_served');
  assert.equal(outStored.best_offer.value.price, 199);
});
