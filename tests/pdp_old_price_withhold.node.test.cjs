'use strict';

// Tests for PDP_OLD_PRICE_WITHHOLD (off | shadow | on, default off) in src/services/pdpLiveOverlay.js,
// and for pdpLiveRefresh.js staying live-answer-only (oldPriceMode: 'off').

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyPdpLiveOverlay,
  createPdpLiveCache,
  pdpOldPriceMode,
  pdpPriceStanding,
  PDP_OLD_PRICE_FLAG,
} = require('../src/services/pdpLiveOverlay');
const { createPdpLiveRefresh } = require('../src/services/pdpLiveRefresh');
const { STATUS } = require('../src/services/ucpLiveOfferRead');
const { buildPdpPayload } = require('../src/pdpBuilder');

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

const LEMON = '48087970185268';
const BERRY = '31760703160372';
const VANILLA = '31760703258676';
const HOST = 'us.laneige.com';
const HANDLE = 'lip-sleeping-mask';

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

function makeProduct({ priceAsOf, extra = {}, variants } = {}) {
  const v = (id, title) => ({
    variant_id: id,
    title,
    options: [{ name: 'Flavor', value: title }],
    price: { amount: 26, currency: 'USD', compare_at: 30 },
    in_stock: true,
    inventory_quantity: 5,
  });
  const product = {
    product_id: 'ext_lsm',
    merchant_id: 'merch_obs_laneige',
    source: 'external_seed',
    title: 'Lip Sleeping Mask',
    image_url: 'https://cdn.example/lsm.jpg',
    price: { amount: 26, currency: 'USD' },
    currency: 'USD',
    destination_url: `https://${HOST}/products/${HANDLE}`,
    default_variant_id: LEMON,
    promotions: [{ label: '10% off' }],
    variants: variants || [v(LEMON, 'Lemon'), v(BERRY, 'Berry'), v(VANILLA, 'Vanilla')],
    ...extra,
  };
  if (priceAsOf !== undefined) product.price_as_of = priceAsOf;
  return product;
}

function makePage({ priceAsOf, extra = {}, variants, offers, includeIntel = false } = {}) {
  const pdp = buildPdpPayload({
    product: makeProduct({ priceAsOf, extra, variants }),
    relatedProducts: [],
    entryPoint: 'agent',
  });
  if (priceAsOf !== undefined) pdp.product = { ...pdp.product, price_as_of: priceAsOf };
  const selector = (pdp.modules || []).find((m) => m.type === 'variant_selector');
  const modules = [{ type: 'canonical', required: true, data: { pdp_payload: pdp } }];
  if (selector) modules.push({ type: 'variant_selector', required: false, data: selector.data });
  if (offers) modules.push({ type: 'offers', required: false, data: offers });
  if (includeIntel) {
    modules.push({
      type: 'product_intel',
      required: false,
      data: { offer_pointers: { default_offer_id: 'of_card', best_price_offer_id: offers?.best_price_offer_id || 'of_card' } },
    });
  }
  return { status: 'success', pdp_version: '2.0', modules, metadata: {} };
}

function cacheWith(answers, { at = NOW - 2 * MIN, handle = HANDLE, country = 'US', currency = 'USD' } = {}) {
  const cache = createPdpLiveCache({ now: () => at });
  cache.record({
    status: STATUS.VERIFIED,
    host: HOST,
    country,
    currency,
    live: new Map(Object.entries(answers).map(([id, a]) => [id, { handle, ...a }])),
    notFound: new Set(),
    askedIds: Object.keys(answers),
  });
  return cache;
}

const cardOf = (p) => p.modules[0].data.pdp_payload.product;
const nested = (p, type) => p.modules[0].data.pdp_payload.modules.find((m) => m.type === type);
const top = (p, type) => p.modules.find((m) => m.type === type);
const byId = (list) => new Map(list.map((v) => [String(v.variant_id), v]));
const ownOffer = (card, offer) => offer.merchant_id === card.merchant_id && offer.product_id === 'ext_lsm';

test('pdpOldPriceMode accepts shadow and on only, defaults off, and stays off in sandbox', () => {
  const mode = (val, extra = {}) => pdpOldPriceMode({
    ...(val === undefined ? {} : { [PDP_OLD_PRICE_FLAG]: val }),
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
});

test('pdpPriceStanding honors 7-day stored window, 10-minute merchant window, and card fallback', () => {
  const standing = (node, fallbackCard = null) => pdpPriceStanding(node, { nowMs: NOW, fallbackCard });
  assert.equal(standing({ price: 20, price_as_of: iso(NOW - 7 * DAY) }), 'fresh');
  assert.equal(standing({ price: 20, price_as_of: iso(NOW - 7 * DAY - 1) }), 'old');
  assert.equal(standing({ price: 20 }), 'undated');
  assert.equal(standing({ price: 20, price_as_of: iso(NOW + 60 * 1000) }), 'undated');
  assert.equal(standing({ price: 0, price_as_of: iso(NOW - 20 * DAY) }), 'unpriced');
  assert.equal(standing({ price: 20, price_source: 'merchant_live', live_read: { status: 'verified', checked_at: iso(NOW - 10 * MIN) } }), 'answered');
  assert.equal(standing({ price: 20, price_source: 'merchant_live', live_read: { status: 'verified', checked_at: iso(NOW - 10 * MIN - 1) } }), 'old');
  assert.equal(standing({ price: 20, price_source: 'merchant_live' }), 'undated');
  assert.equal(standing({ price: 20, price_source: 'merchant_cache', price_as_of: iso(NOW - 5 * MIN) }), 'answered');
  assert.equal(standing({ price: 20, price_source: 'merchant_cache', price_as_of: iso(NOW - 11 * MIN) }), 'old');
  assert.equal(standing({ price: 20 }, { price_as_of: iso(NOW - 2 * DAY) }), 'fresh');
  assert.equal(standing({ price: 20, price_as_of: iso(NOW - 12 * DAY) }, { price_as_of: iso(NOW - 2 * DAY) }), 'old');
});

test('off mode: cold cache miss returns null even for old/undated PDP', () => {
  const old = makePage({ priceAsOf: iso(NOW - 20 * DAY) });
  const undated = makePage();
  assert.equal(withEnv({ [PDP_OLD_PRICE_FLAG]: undefined }, () => applyPdpLiveOverlay(old, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), now: () => NOW,
  })), null);
  assert.equal(withEnv({ [PDP_OLD_PRICE_FLAG]: 'off' }, () => applyPdpLiveOverlay(undated, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), now: () => NOW,
  })), null);
});

test('shadow mode: cold miss and partial hit keep payload unaltered and emit structured counts', () => {
  const offers = {
    best_price_offer_id: 'of_card',
    offers: [{
      offer_id: 'of_card', merchant_id: 'merch_obs_laneige', product_id: 'ext_lsm', selected_variant_id: LEMON,
      price: { amount: 26, currency: 'USD' }, inventory: { in_stock: true },
    }],
  };
  const old = makePage({ priceAsOf: iso(NOW - 20 * DAY), offers });
  const logs = [];
  const cold = withEnv({ [PDP_OLD_PRICE_FLAG]: 'shadow' }, () => applyPdpLiveOverlay(old, {
    market: 'US',
    cache: createPdpLiveCache({ now: () => NOW }),
    isCardOffer: ownOffer,
    now: () => NOW,
    log: (event, fields) => logs.push({ event, fields }),
  }));
  assert.equal(cold.payload, old, 'shadow must return exact unaltered payload on cold miss');
  assert.deepEqual(cold.stats.old_price, {
    mode: 'shadow',
    card_standing: 'old',
    card_withheld: true,
    variants: 3,
    answered: 0,
    fresh: 0,
    old: 3,
    undated: 0,
    unpriced: 0,
    lose_price: 3,
    offers_lose_price: 1,
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'pdp_old_price');
  assert.equal(logs[0].fields.mode, 'shadow');
  assert.equal(logs[0].fields.lose_price, 3);

  // Missing market still logs in shadow without altering payload.
  const noMarket = withEnv({ [PDP_OLD_PRICE_FLAG]: 'shadow' }, () => applyPdpLiveOverlay(old, {
    market: '', cache: createPdpLiveCache({ now: () => NOW }), isCardOffer: ownOffer, now: () => NOW,
  }));
  assert.equal(noMarket.payload, old);
  assert.equal(noMarket.stats.old_price.card_withheld, true);

  // Partial hit: BERRY live, LEMON + VANILLA old — patches BERRY identically to off, counts 2 old.
  const partialCache = cacheWith({ [BERRY]: { amount: 24, currency: 'USD', available: true } });
  const partialOff = withEnv({ [PDP_OLD_PRICE_FLAG]: 'off' }, () => applyPdpLiveOverlay(old, {
    market: 'US', cache: partialCache, isCardOffer: ownOffer, now: () => NOW,
  }));
  const partialShadow = withEnv({ [PDP_OLD_PRICE_FLAG]: 'shadow' }, () => applyPdpLiveOverlay(old, {
    market: 'US', cache: partialCache, isCardOffer: ownOffer, now: () => NOW,
  }));
  assert.deepEqual(partialShadow.payload, partialOff.payload);
  assert.deepEqual(partialShadow.stats.old_price, {
    mode: 'shadow',
    card_standing: 'old',
    card_withheld: true,
    variants: 3,
    answered: 1,
    fresh: 0,
    old: 2,
    undated: 0,
    unpriced: 0,
    lose_price: 2,
    offers_lose_price: 1,
  });

  // Fresh cold miss: nothing would lose price.
  const fresh = makePage({ priceAsOf: iso(NOW - 2 * DAY), offers });
  const freshShadow = withEnv({ [PDP_OLD_PRICE_FLAG]: 'shadow' }, () => applyPdpLiveOverlay(fresh, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), isCardOffer: ownOffer, now: () => NOW,
  }));
  assert.equal(freshShadow.payload, fresh);
  assert.equal(freshShadow.stats.old_price.card_standing, 'fresh');
  assert.equal(freshShadow.stats.old_price.card_withheld, false);
  assert.equal(freshShadow.stats.old_price.lose_price, 0);
  assert.equal(freshShadow.stats.old_price.offers_lose_price, 0);
});

test('on mode: cold miss on old/undated PDP strips money & stock everywhere and leaves other sellers intact', () => {
  const offers = {
    best_price_offer_id: 'of_card',
    offers: [
      {
        offer_id: 'of_card', merchant_id: 'merch_obs_laneige', product_id: 'ext_lsm', selected_variant_id: LEMON,
        price: { amount: 26, currency: 'USD' }, inventory: { in_stock: true },
        commerce_facts_v1: { regional_price: { amount: 26, currency: 'USD' }, availability: { status: 'in_stock' } },
      },
      {
        offer_id: 'of_other', merchant_id: 'merch_obs_sephora', product_id: 'ext_other',
        price: { amount: 29, currency: 'USD' }, inventory: { in_stock: true },
      },
    ],
  };
  const input = makePage({
    priceAsOf: iso(NOW - 14 * DAY),
    offers,
    includeIntel: true,
    variants: [
      { variant_id: LEMON, title: 'Lemon', options: [{ name: 'Flavor', value: 'Lemon' }], price: { amount: 26, currency: 'USD' }, in_stock: true, inventory_quantity: 5 },
      { variant_id: 'SKU-BLUE', sku: 'SKU-BLUE', title: 'Blue', options: [{ name: 'Flavor', value: 'Blue' }], price: { amount: 26, currency: 'USD' }, in_stock: true },
    ],
  });
  const snapshot = JSON.stringify(input);
  const out = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(input, {
    market: 'US',
    cache: createPdpLiveCache({ now: () => NOW }),
    isCardOffer: ownOffer,
    presentationFields: ['payment_pricing'],
    now: () => NOW,
  }));
  assert.equal(JSON.stringify(input), snapshot, 'input payload is never mutated');
  const card = cardOf(out.payload);
  assert.equal(card.price, undefined);
  assert.equal(card.currency, undefined);
  assert.equal(card.availability, undefined);
  assert.equal(card.in_stock, undefined);
  assert.equal(card.price_as_of, undefined);
  assert.deepEqual(card.commerce_verification, {
    required: true, status: 'live_quote_required', reasons: ['stale_snapshot'], price_trusted: false, availability_trusted: false,
  });
  for (const list of [card.variants, nested(out.payload, 'variant_selector').data.variants, top(out.payload, 'variant_selector').data.variants]) {
    for (const v of list) {
      assert.equal(v.price, undefined, `variant ${v.variant_id} price stripped`);
      assert.equal(v.availability, undefined, `variant ${v.variant_id} availability stripped`);
      assert.equal(v.commerce_verification.status, 'live_quote_required', `variant ${v.variant_id} marked`);
    }
  }
  const promo = nested(out.payload, 'price_promo');
  assert.equal(promo.data.price, undefined);
  assert.equal(promo.data.promotions, undefined);
  assert.equal(promo.data.commerce_verification.status, 'live_quote_required');

  const offersData = top(out.payload, 'offers').data;
  const mine = offersData.offers.find((o) => o.offer_id === 'of_card');
  const theirs = offersData.offers.find((o) => o.offer_id === 'of_other');
  assert.equal(mine.price, null);
  assert.deepEqual(mine.availability, { in_stock: null, inventory_quantity: null });
  assert.equal(mine.freshness_ts, null);
  assert.equal(mine.inventory, undefined);
  assert.equal(mine.commerce_facts_v1, undefined);
  assert.equal(mine.commerce_verification.status, 'live_quote_required');
  assert.equal(theirs, offers.offers[1], 'other seller offer untouched');
  assert.equal(offersData.best_price_offer_id, 'of_other');
  assert.equal(top(out.payload, 'product_intel').data.offer_pointers.best_price_offer_id, 'of_other');
  assert.equal(top(out.payload, 'product_intel').data.offer_pointers.default_offer_id, 'of_card');

  // Undated PDP with no other priced offer deletes best_price_offer_id cleanly.
  const onlyMine = makePage({
    offers: { best_price_offer_id: 'of_card', offers: [offers.offers[0]] },
    includeIntel: true,
  });
  const undatedOut = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(onlyMine, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), isCardOffer: ownOffer, now: () => NOW,
  }));
  assert.equal('best_price_offer_id' in top(undatedOut.payload, 'offers').data, false);
  assert.equal('best_price_offer_id' in top(undatedOut.payload, 'product_intel').data.offer_pointers, false);
});

test('on mode: live cache hit serves merchant answer even beside stale stored as-of; partial hit keeps live variant and withholds stale default', () => {
  const oldAsOf = iso(NOW - 20 * DAY);
  const full = makePage({ priceAsOf: oldAsOf });
  const fullCache = cacheWith({
    [LEMON]: { amount: 24, currency: 'USD', available: true },
    [BERRY]: { amount: 25, currency: 'USD', available: true },
    [VANILLA]: { amount: 26, currency: 'USD', available: false },
  });
  const fullOut = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(full, {
    market: 'US', cache: fullCache, now: () => NOW,
  }));
  assert.equal(cardOf(fullOut.payload).price.current.amount, 24);
  assert.equal(cardOf(fullOut.payload).price_source, 'merchant_live');
  assert.equal(cardOf(fullOut.payload).commerce_verification, undefined);
  assert.equal(fullOut.stats.old_price.card_standing, 'answered');
  assert.equal(fullOut.stats.old_price.lose_price, 0);

  // Partial hit: BERRY live (in stock), default LEMON + VANILLA unanswered & old.
  const partialCache = cacheWith({ [BERRY]: { amount: 23, currency: 'USD', available: true } });
  const partialOut = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(full, {
    market: 'US', cache: partialCache, now: () => NOW,
  }));
  const card = cardOf(partialOut.payload);
  const v = byId(card.variants);
  assert.equal(v.get(BERRY).price.current.amount, 23);
  assert.equal(v.get(BERRY).live_read.status, STATUS.VERIFIED);
  assert.equal(v.get(LEMON).price, undefined);
  assert.equal(v.get(LEMON).commerce_verification.status, 'live_quote_required');
  assert.equal(v.get(VANILLA).price, undefined);
  assert.equal(card.price, undefined, 'default variant unanswered & old: headline price withheld');
  assert.equal(card.commerce_verification.status, 'live_quote_required');
  assert.equal(card.availability.in_stock, true, 'live in-stock answer on BERRY keeps card in stock');
  assert.equal(card.live_read.status, 'variants_only');
});

test('on mode: fresh stored PDP stays untouched; own-money unavailable variant stays untouched; commerceBlocked returns null', () => {
  const fresh = makePage({ priceAsOf: iso(NOW - 3 * DAY) });
  const freshOut = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(fresh, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), now: () => NOW,
  }));
  assert.equal(freshOut.payload, fresh);
  assert.equal(freshOut.stats.old_price.card_standing, 'fresh');

  const withUnavail = makePage({
    priceAsOf: iso(NOW - 20 * DAY),
    variants: [
      { variant_id: LEMON, title: 'Lemon', options: [{ name: 'Flavor', value: 'Lemon' }], price: { amount: 26, currency: 'USD' }, in_stock: false, current_own_offer_status: 'unavailable' },
      { variant_id: BERRY, title: 'Berry', options: [{ name: 'Flavor', value: 'Berry' }], price: { amount: 26, currency: 'USD' }, in_stock: true },
    ],
  });
  const uOut = withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(withUnavail, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), now: () => NOW,
  }));
  const uVars = byId(cardOf(uOut.payload).variants);
  assert.equal(uVars.get(LEMON).current_own_offer_status, 'unavailable');
  assert.equal(uVars.get(LEMON).commerce_verification, undefined, 'own-money unavailable variant is untouched');
  assert.equal(uVars.get(BERRY).commerce_verification.status, 'live_quote_required');

  const blocked = makePage({ priceAsOf: iso(NOW - 20 * DAY), extra: { transaction_ready: false } });
  assert.equal(withEnv({ [PDP_OLD_PRICE_FLAG]: 'on' }, () => applyPdpLiveOverlay(blocked, {
    market: 'US', cache: createPdpLiveCache({ now: () => NOW }), now: () => NOW,
  })), null);
});

test('pdpLiveRefresh stays live-answer-only when PDP_OLD_PRICE_WITHHOLD is shadow or on', async () => {
  const secret = 's'.repeat(48);
  const page = makePage({ priceAsOf: iso(NOW - 20 * DAY) });
  const cache = createPdpLiveCache({ now: () => NOW });
  const refresh = createPdpLiveRefresh({
    mode: () => 'on',
    secrets: () => ({ current: secret, previous: '' }),
    getReader: () => ({ readLive: async () => ({ status: STATUS.TIMEOUT }) }),
    cache: () => cache,
    isCardOfferFor: () => ownOffer,
    now: () => NOW,
  });
  const desc = refresh.descriptor(page, { optedIn: true, market: 'US', cardListingId: 'ext_lsm' });
  assert.ok(desc);
  for (const mode of ['shadow', 'on']) {
    const res = await withEnv({ [PDP_OLD_PRICE_FLAG]: mode }, () => refresh.read({ token: desc.token, page, market: 'US' }));
    assert.equal(res.body.live_refresh.outcome, 'no_answer', `mode=${mode} must not report confirmed on empty live read`);
  }
});
