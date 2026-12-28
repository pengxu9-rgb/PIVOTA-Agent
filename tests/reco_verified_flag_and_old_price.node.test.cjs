'use strict';

// Tests for the recommendations honest price_verified fix (stored PDP answers must never claim
// price_verified: true) and the default-off RECO_OLD_PRICE_WITHHOLD (off | shadow | on) switch.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeRecommendProducts,
  verifyPriceAnswerOfPdpProduct,
  recoOldPriceMode,
  recoLivePriceMode,
  RECO_OLD_PRICE_FLAG,
  RECO_LIVE_PRICE_FLAG,
} = require('../src/agentSignals/recommendProducts');

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let out;
  try {
    out = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}

function makeItem(id, price, overrides = {}) {
  return {
    step: 'serum',
    score: 86,
    brand: 'Quillora',
    name: `Item ${id}`,
    sku: { product_id: id, merchant_id: 'merch_1', name: `Item ${id}` },
    price: { amount: price, currency: 'USD' },
    url: `https://shop.example/p/${id}`,
    reasons: ['gentle hydrating formula', 'fits within your $40 budget'],
    notes: ['stays under your budget', 'lightweight gel texture'],
    warnings: ['patch test first'],
    constraint_notes: ['comfortably within your $40 budget'],
    ...overrides,
  };
}

function laneResult(items) {
  return {
    norm: {
      payload: {
        recommendations: items,
        confidence: 0.8,
        missing_info: [],
        warnings: [],
        grounding_status: 'grounded',
        recommendation_meta: { source_mode: 'catalog_grounded' },
      },
    },
  };
}

test('recoOldPriceMode and recoLivePriceMode accept only their valid modes, default off, and stay off in sandbox', () => {
  const mode = (val, extra = {}) => recoOldPriceMode({
    ...(val === undefined ? {} : { [RECO_OLD_PRICE_FLAG]: val }),
    ...extra,
  });
  for (const val of [undefined, '', 'off', 'true', '1', 'yes', 'enforce']) {
    assert.equal(mode(val), 'off', String(val));
  }
  assert.equal(mode('shadow'), 'shadow');
  assert.equal(mode(' SHADOW '), 'shadow');
  assert.equal(mode('on'), 'on');
  assert.equal(mode(' ON '), 'on');
  assert.equal(mode('on', { PIVOTA_ENV: 'sandbox' }), 'off');

  const liveMode = (val, extra = {}) => recoLivePriceMode({
    ...(val === undefined ? {} : { [RECO_LIVE_PRICE_FLAG]: val }),
    ...extra,
  });
  for (const val of [undefined, '', 'off', 'on', 'shadow', 'true']) {
    assert.equal(liveMode(val), 'off', String(val));
  }
  assert.equal(liveMode('honest'), 'honest');
  assert.equal(liveMode(' HONEST '), 'honest');
  assert.equal(liveMode('withhold'), 'withhold');
  assert.equal(liveMode('withhold', { PIVOTA_ENV: 'sandbox' }), 'off');
});

test('default mode: explicit merchant_live: false never claims price_verified: true', async () => {
  const now = Date.now();
  const h = makeRecommendProducts({
    generate: async () => laneResult([makeItem('sig_same', 30), makeItem('sig_diff', 35)]),
    isEnabled: () => true,
    verifyPrice: async ({ product_id }) => (product_id === 'sig_same'
      ? { price: 30, currency: 'USD', in_stock: false, merchant_live: false, price_as_of: iso(now - 2 * DAY) }
      : { price: 32, currency: 'USD', in_stock: false, merchant_live: false, price_as_of: iso(now - 10 * DAY) }),
  });
  const res = await withEnv({ [RECO_OLD_PRICE_FLAG]: undefined }, () => h({ payload: { need: 'serum', limit: 2 } }, {}));
  const [same, diff] = res.signals.map((s) => s.value);
  assert.equal(same.product.price_verified, false);
  assert.equal(same.product.price, 30);
  assert.equal(same.watchouts.some((w) => /live availability check/.test(w)), false);
  assert.equal(diff.product.price_verified, false);
  assert.equal(diff.product.price, 32);
  assert.equal(diff.watchouts.some((w) => /price updated from stored catalog check: 35 USD -> 32 USD/.test(w)), true);
  assert.equal(diff.watchouts.some((w) => /price updated by live check/.test(w)), false);
  assert.deepEqual(res.metadata.price_verification, {
    checked: 2,
    confirmed: 0,
    updated: 0,
    unavailable: 0,
    unresolvable: 0,
    unchecked: 0,
    stored: 2,
  });
});

test('RECO_LIVE_PRICE_MODE=honest: real verifyPriceAnswerOfPdpProduct stored/expired PDP answers are never marked price_verified: true', async () => {
  const now = Date.now();
  const storedPdp = { price: 30, currency: 'USD', in_stock: true, price_as_of: iso(now - 20 * DAY) };
  const livePdp = {
    price: 35,
    currency: 'USD',
    in_stock: true,
    price_source: 'merchant_live',
    live_read: { status: 'verified', checked_at: iso(now - 2 * MIN) },
  };
  const expiredLivePdp = {
    price: 28,
    currency: 'USD',
    in_stock: true,
    price_source: 'merchant_live',
    live_read: { status: 'verified', checked_at: iso(now - 11 * MIN) },
  };
  const freshCachePdp = {
    price: 22,
    currency: 'USD',
    in_stock: true,
    price_source: 'merchant_cache',
    price_as_of: iso(now - 3 * MIN),
  };

  // Enumerable contract remains unchanged: 'merchant_live' in stored === false.
  const storedAnswer = verifyPriceAnswerOfPdpProduct(storedPdp);
  assert.equal('merchant_live' in storedAnswer, false);

  const answers = {
    sig_stored: storedAnswer,
    sig_live: verifyPriceAnswerOfPdpProduct(livePdp),
    sig_expired: verifyPriceAnswerOfPdpProduct(expiredLivePdp),
    sig_cache: verifyPriceAnswerOfPdpProduct(freshCachePdp),
  };
  const h = makeRecommendProducts({
    generate: async () => laneResult([
      makeItem('sig_stored', 30),
      makeItem('sig_live', 35),
      makeItem('sig_expired', 28),
      makeItem('sig_cache', 22),
    ]),
    isEnabled: () => true,
    verifyPrice: async ({ product_id }) => answers[product_id],
  });
  const res = await withEnv({ [RECO_OLD_PRICE_FLAG]: undefined, [RECO_LIVE_PRICE_FLAG]: 'honest' }, () => h({ payload: { need: 'serum', limit: 4 } }, {}));
  const byId = new Map(res.signals.map((s) => [s.subject.id, s.value.product]));
  assert.equal(byId.get('sig_stored').price_verified, false, 'stored PDP must not claim verified');
  assert.equal(byId.get('sig_live').price_verified, true, 'fresh merchant_live PDP stays verified');
  assert.equal(byId.get('sig_expired').price_verified, false, 'expired (>10 min) merchant_live must not claim verified');
  assert.equal(byId.get('sig_cache').price_verified, true, 'fresh (<=10 min) merchant_cache stays verified');
  assert.deepEqual(res.metadata.price_verification, {
    checked: 4,
    confirmed: 2,
    updated: 0,
    unavailable: 0,
    unresolvable: 0,
    unchecked: 0,
    stored: 2,
  });
  // With both switches off, stored PDP provenance keeps legacy byte-identical golden behavior.
  const offRes = await withEnv({ [RECO_OLD_PRICE_FLAG]: undefined, [RECO_LIVE_PRICE_FLAG]: undefined }, () => h({ payload: { need: 'serum', limit: 4 } }, {}));
  assert.equal(new Map(offRes.signals.map((s) => [s.subject.id, s.value.product])).get('sig_stored').price_verified, true);
});

test('shadow mode: responses match off byte-for-byte (minus random ids/latency) and log counts', async () => {
  const now = Date.now();
  const items = [
    makeItem('sig_live', 30),
    makeItem('sig_cache', 25),
    makeItem('sig_fresh', 20),
    makeItem('sig_old', 18),
    makeItem('sig_undated', 15),
    makeItem('sig_stub', 12),
    makeItem('sig_down', 10),
  ];
  const verifyPrice = async ({ product_id }) => {
    if (product_id === 'sig_live') return { price: 30, currency: 'USD', merchant_live: true, price_as_of: iso(now) };
    if (product_id === 'sig_cache') return { price: 25, currency: 'USD', merchant_live: true, price_as_of: iso(now - 2 * MIN) };
    if (product_id === 'sig_fresh') return { price: 20, currency: 'USD', merchant_live: false, price_as_of: iso(now - 2 * DAY) };
    if (product_id === 'sig_old') return { price: 18, currency: 'USD', merchant_live: false, price_as_of: iso(now - 9 * DAY) };
    if (product_id === 'sig_undated') return { price: 15, currency: 'USD', merchant_live: false };
    if (product_id === 'sig_stub') return { price: 12, currency: 'USD' };
    return null;
  };
  const logs = [];
  const make = () => makeRecommendProducts({
    generate: async () => laneResult(items.map((x) => ({ ...x, sku: { ...x.sku }, price: { ...x.price } }))),
    isEnabled: () => true,
    verifyPrice,
    now: () => now,
    logger: { info: (fields, msg) => logs.push({ fields, msg }) },
  });
  const strip = (r) => JSON.stringify(r, (k, v) => (
    k === 'recommendation_id' || k === 'recommendation_set_id' || k === 'latency_ms' ? undefined : v
  ));
  const off = await withEnv({ [RECO_OLD_PRICE_FLAG]: 'off' }, () => make()({ payload: { need: 'serum', limit: 7 } }, {}));
  logs.length = 0;
  const shadow = await withEnv({ [RECO_OLD_PRICE_FLAG]: 'shadow' }, () => make()({ payload: { need: 'serum', limit: 7 } }, {}));
  assert.equal(strip(shadow), strip(off), 'shadow must never alter the served response');
  const event = logs.find((entry) => entry.msg === 'recommend_old_price');
  assert.ok(event, 'shadow must emit recommend_old_price log');
  assert.deepEqual(event.fields, {
    event: 'recommend_old_price',
    mode: 'shadow',
    rows: 7,
    live: 1,
    cache: 1,
    stored_fresh: 1,
    stored_old: 1,
    stored_undated: 2,
    unavailable: 1,
    unchecked: 0,
    unpriced: 0,
    lose_price: 5,
  });
});

test('on mode: withholds non-live prices before ceiling enforcement and logs counts', async () => {
  const now = Date.now();
  // sig_old ($35, stored old) used to rank above sig_live ($38, live) and look conforming under $40.
  // sig_unchecked is beyond the verify window (limit 2 + extra 2 = 4, here 5+ items via ceiling).
  const items = [
    makeItem('sig_old', 35),
    makeItem('sig_fresh', 30),
    makeItem('sig_violator', 50),
    makeItem('sig_live', 38),
    makeItem('sig_cache', 28),
    makeItem('sig_down', 22),
    makeItem('sig_stub', 19),
    makeItem('sig_expired', 17),
    makeItem('sig_unchecked', 12),
  ];
  const verifyPrice = async ({ product_id }) => {
    if (product_id === 'sig_old') return verifyPriceAnswerOfPdpProduct({ price: 35, currency: 'USD', price_as_of: iso(now - 10 * DAY) });
    if (product_id === 'sig_fresh') return verifyPriceAnswerOfPdpProduct({ price: 30, currency: 'USD', price_as_of: iso(now - 1 * DAY) });
    if (product_id === 'sig_violator') return { price: 50, currency: 'USD', merchant_live: true, price_as_of: iso(now) };
    if (product_id === 'sig_live') return { price: 38, currency: 'USD', merchant_live: true, price_as_of: iso(now) };
    if (product_id === 'sig_cache') return { price: 28, currency: 'USD', merchant_live: true, price_as_of: iso(now - 5 * MIN) };
    if (product_id === 'sig_down') return null;
    if (product_id === 'sig_stub') return { price: 19, currency: 'USD' };
    if (product_id === 'sig_expired') return { price: 17, currency: 'USD', merchant_live: true, price_as_of: iso(now - 12 * MIN) };
    return { price: 12, currency: 'USD', merchant_live: true, price_as_of: iso(now) };
  };
  const logs = [];
  const h = makeRecommendProducts({
    generate: async () => laneResult(items),
    isEnabled: () => true,
    verifyPrice,
    now: () => now,
    logger: { info: (fields, msg) => logs.push({ fields, msg }) },
  });
  const res = await withEnv(
    { [RECO_OLD_PRICE_FLAG]: 'on' },
    () => h({ payload: { need: 'serum', limit: 6, constraints: { price_max: 40 } } }, {}),
  );
  // First two conforming live/cache items lead; withheld items fill 'unverifiable' rung; live violator is not ahead of them.
  const ids = res.signals.map((s) => s.subject.id);
  assert.deepEqual(ids.slice(0, 2), ['sig_live', 'sig_cache']);
  assert.equal(ids.includes('sig_violator'), false);
  const byId = new Map(res.signals.map((s) => [s.subject.id, s.value]));

  for (const liveId of ['sig_live', 'sig_cache']) {
    assert.equal(byId.get(liveId).product.price_verified, true);
    assert.equal(byId.get(liveId).commerce_verification, undefined);
  }
  for (const withheldId of ['sig_old', 'sig_fresh', 'sig_down', 'sig_stub']) {
    const v = byId.get(withheldId);
    assert.equal(v.product.price, null, `${withheldId} price withheld`);
    assert.equal(v.product.currency, null, `${withheldId} currency withheld`);
    assert.equal(v.product.price_verified, false, `${withheldId} unverified`);
    assert.deepEqual(v.commerce_verification, {
      required: true,
      status: 'live_quote_required',
      reasons: ['stale_snapshot'],
      price_trusted: false,
      availability_trusted: false,
    });
    assert.equal(v.why.some((line) => /budget/i.test(line)), false, `${withheldId} budget claim stripped from why`);
    assert.equal(v.notes.some((line) => /budget/i.test(line)), false, `${withheldId} budget claim stripped from notes`);
    assert.equal(v.watchouts.some((line) => /within your \$40 budget/i.test(line)), false, `${withheldId} budget claim stripped from watchouts`);
    assert.equal(v.watchouts[0], 'price_max 40 USD not verified: no catalog price');
  }
  assert.equal(res.metadata.price_verification.withheld, 6);
  const event = logs.find((entry) => entry.msg === 'recommend_old_price');
  assert.ok(event);
  assert.equal(event.fields.mode, 'on');
  assert.equal(event.fields.live, 1);
  assert.equal(event.fields.cache, 1);
  assert.equal(event.fields.lose_price, 4);
  assert.equal(event.fields.rows, 6);
});

test('RECO_LIVE_PRICE_MODE=withhold behaves like RECO_OLD_PRICE_WITHHOLD=on', async () => {
  const logs = [];
  const h = makeRecommendProducts({
    generate: async () => laneResult([makeItem('sig_a', 24)]),
    isEnabled: () => true,
    verifyPrice: async () => verifyPriceAnswerOfPdpProduct({ price: 24, currency: 'USD' }),
    logger: { info: (fields, msg) => logs.push({ fields, msg }) },
  });
  const res = await withEnv(
    { [RECO_OLD_PRICE_FLAG]: 'off', [RECO_LIVE_PRICE_FLAG]: 'withhold' },
    () => h({ payload: { need: 'serum', limit: 1 } }, {}),
  );
  const v = res.signals[0].value;
  assert.equal(v.product.price, null);
  assert.equal(v.product.price_verified, false);
  assert.equal(v.commerce_verification.status, 'live_quote_required');
  assert.equal(logs.find((e) => e.msg === 'recommend_old_price').fields.mode, 'on');
});

test('on mode without verifyPrice wired withholds all stored prices', async () => {
  const logs = [];
  const h = makeRecommendProducts({
    generate: async () => laneResult([makeItem('sig_a', 24)]),
    isEnabled: () => true,
    logger: { info: (fields, msg) => logs.push({ fields, msg }) },
  });
  const res = await withEnv({ [RECO_OLD_PRICE_FLAG]: 'on' }, () => h({ payload: { need: 'serum', limit: 1 } }, {}));
  const v = res.signals[0].value;
  assert.equal(v.product.price, null);
  assert.equal(v.product.currency, null);
  assert.equal(v.product.price_verified, false);
  assert.equal(v.commerce_verification.status, 'live_quote_required');
  assert.deepEqual(logs.find((e) => e.msg === 'recommend_old_price').fields, {
    event: 'recommend_old_price',
    mode: 'on',
    rows: 1,
    live: 0,
    cache: 0,
    stored_fresh: 0,
    stored_old: 0,
    stored_undated: 0,
    unavailable: 0,
    unchecked: 1,
    unpriced: 0,
    lose_price: 1,
  });
});
