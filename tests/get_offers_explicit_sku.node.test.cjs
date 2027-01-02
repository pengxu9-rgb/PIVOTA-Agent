'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');

const requested = '41100000000001';
const sibling = '52200000000002';
const page = 'https://shop.invalid/products/scent';
const cart = (id) => ({ variant_id: id, cart_url: 'https://shop.invalid/cart/' + id + ':1' });
const item = (variant_id) => ({ variant_id, quantity: 1 });
const source = (variant_id) => ({ type: 'external_seed', variant_id, variant_match: 'exact', seed_id: 'eps_scent', canonical_url: page });
const exact = {
  offer_id: 'exact', merchant_id: 'shop_one', price: 19.99, currency: 'USD', in_stock: false,
  source: source(requested), execution_spec: cart(requested),
};

async function read(offers, market, deps = {}, args = {}) {
  return makeGetOffers({
    variantIdEnabled: true,
    fetchOffers: async () => ({ offers }),
    ...deps,
  })({ payload: { product_id: 'sig_' + 'a'.repeat(32), variant_id: requested, market, ...args } });
}

for (const market of ['US', undefined]) {
  for (const [kind, conflict] of [
    ['sibling source', { source: source(sibling) }],
    ['sibling item', { internal_checkout_items: [item(sibling)] }],
    ['mixed items', { internal_checkout_items: [item(requested), item(sibling)] }],
    ['unbound item', { internal_checkout_items: [{ quantity: 1 }] }],
    ['conflicting product page', { execution_spec: { ...cart(requested), pdp_url: page + '?variant=' + sibling } }],
    ['wrong live lookup', { requires_live_verification: { lookup_variant_id: sibling } }],
    ['fallback source with matching ID but no cart URL', {
      source: { ...source(requested), variant_match: 'fallback' }, execution_spec: { variant_id: requested },
    }],
  ]) {
    test('explicit SKU refuses ' + kind + ' before ranking (' + (market || 'no market') + ')', async () => {
      let reads = 0;
      const result = await read([{ ...exact, price: 1.23, in_stock: true, ...conflict }], market, {
        readOffersLive: async () => { reads++; },
      });
      assert.equal(reads, 0);
      assert.equal(result.metadata.reason, 'variant_not_offered');
      assert.equal(result.metadata.withheld_other_variant_count, 1);
      assert.equal(result.best_offer, null);
      assert.deepEqual(result.signals, []);
    });
  }
}

test('a matching cart cannot let a sibling price or stock displace the requested SKU', async () => {
  const bad = { ...exact, offer_id: 'cheap', source: source(sibling), price: 1.23, in_stock: true };
  const own = { ...exact, variants: [{ variant_id: requested, price: 19.99 }, { variant_id: sibling, price: 1.23 }] };
  const result = await read([bad, own], 'US', {}, { limit: 1 });
  assert.equal(result.metadata.withheld_other_variant_count, 1);
  assert.equal(result.signals.length, 1);
  assert.equal(result.best_offer.value.price, 19.99);
  assert.equal(result.best_offer.value.in_stock, false);
  assert.deepEqual(result.best_offer.value.variants.map(v => v.variant_id), [requested]);
  assert.equal(own.variants.length, 2);
});

test('an explicit ID takes priority and keeps equivalent GID, URL and item evidence', async () => {
  const own = {
    ...exact, source: source(page + '?variant=' + requested + '#offer'),
    internal_checkout_items: [item('gid://shopify/ProductVariant/' + requested)],
  };
  const result = await read([own], 'US', {
    partnerInputEnabled: () => true,
    fetchOffers: async (args) => {
      assert.equal(args.variant_id, requested);
      assert.equal(args.product_url, undefined);
      assert.equal(args.gtin, undefined);
      return { offers: [own] };
    },
  }, { product_url: page + '?variant=' + sibling, gtin: 'invalid' });
  assert.equal(result.metadata.offer_count, 1);
  assert.equal(result.metadata.variant_id, requested);
});

test('an explicit matching cart permalink remains proof only with consistent IDs', async () => {
  const fallback = { ...source(requested), variant_match: 'fallback' };
  const withCart = { ...exact, execution_spec: { cart_url: cart(requested).cart_url }, source: fallback };
  assert.equal((await read([withCart], 'US')).metadata.offer_count, 1);
  const bad = { ...withCart, source: { ...fallback, variant_id: sibling } };
  assert.equal((await read([bad], 'US')).metadata.offer_count, 0);
});

test('an unrelated merchant read cannot become an explicit SKU price or reach seller checks', async () => {
  let checked = 0;
  const getOffers = makeGetOffers({
    variantIdEnabled: true,
    fetchOffers: async () => ({ offers: [exact] }),
    readOffersLive: async ([offer]) => ({
      offers: [{ ...offer, live_read: { status: 'verified', variant_id: sibling }, price: 1.23, in_stock: true }],
    }),
  });
  const result = await getOffers({ payload: { product_id: 'p1', variant_id: requested, market: 'US' } }, {
    checkSellerOffers: async () => { checked++; return new Map(); },
  });
  assert.equal(checked, 0);
  assert.equal(result.metadata.reason, 'variant_not_offered');
  assert.equal(result.metadata.withheld_other_variant_count, 1);
  assert.equal(result.metadata.offer_count, 0);
});

test('a conflicting replacement cart is neither served nor cached for an explicit SKU', async () => {
  let calls = 0;
  let writes = 0;
  const result = await read([], 'US', {
    fetchOffers: async (args) => {
      calls++;
      assert.equal(args.variant_id, requested);
      if (!args.live_verifications) {
        return { offers: [{ ...exact, execution_spec: null, requires_live_verification: { lookup_variant_id: requested } }] };
      }
      return { offers: [{ ...exact, source: source(sibling), in_stock: true, live_verification: { status: 'verified', variant_id: requested } }] };
    },
    readOffersLive: async ([offer]) => ({ offers: [{ ...offer, in_stock: true, live_read: {
      status: 'verified', handle: 'scent', variant_id: requested, currency: 'USD', amount: 19.99, available: true, host: 'shop.invalid',
    } }] }),
    liveCartMode: () => 'on', liveVerificationSecret: () => 'test'.repeat(10),
    priceCache: { recordVerifiedPrice: () => { writes++; } },
  });
  assert.equal(calls, 2);
  assert.equal(writes, 0);
  assert.equal(result.signals.length, 1);
  assert.equal(result.best_offer.value.execution_spec, null);
});

test('explicit SKU cannot be replaced by unrelated live catalog expansion', async () => {
  let serves = 0;
  const result = await read([], 'US', {
    liveLane: {
      mode: () => 'on', doorCall: () => ({ synthetic: false, startedAtMs: 1 }), observe() {},
      serve: async () => { serves++; return { offers: [exact] }; },
    },
  });
  assert.equal(serves, 0);
  assert.equal(result.metadata.offer_count, 0);
});

test('when explicit variant support is off, a variant argument still has no effect', async () => {
  const listing = { ...exact, source: source(sibling) };
  const result = await read([listing], 'US', { variantIdEnabled: false });
  assert.equal(result.metadata.offer_count, 1);
  assert.equal(result.metadata.variant_id, undefined);
});
