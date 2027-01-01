'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeGetOffers, mapOffersResolveResponse } = require('../src/agentSignals/intelligenceReads');

const url = 'https://shop.invalid/products/serum';
const product = 'sig_' + 'a'.repeat(32);
const resolved = { by: 'product_url', status: 'resolved' };
const pin = url + '?variant=411';
const item = variant_id => ({ variant_id, quantity: 1 });
function offer(variant_id = '411', extra = {}) {
  return {
    offer_id: 'offer_' + variant_id, merchant_id: 'shop', merchant_name: 'Shop',
    price: variant_id === '411' ? 19.99 : 1.23, currency: 'USD', in_stock: variant_id !== '411',
    source: { type: 'external_seed', seed_id: 'eps_test', canonical_url: url, variant_id, variant_match: 'exact' },
    ...extra,
  };
}

async function read(offers, { args = { product_url: pin }, sku = null, resolution = resolved, deps = {} } = {}) {
  const calls = [];
  const get = makeGetOffers({
    partnerInputEnabled: () => true, fetchOffers: async (request) => {
      calls.push(request);
      return mapOffersResolveResponse({
        input: { product_id: product, sku_id: sku }, subject_resolution: resolution, offers,
      });
    },
    ...deps,
  });
  const answer = await get({ payload: args });
  return { answer, calls };
}

for (const market of ['US', undefined]) {
  for (const variantIdEnabled of [false, true]) {
    test('product-only resolution keeps the requested option before the price cut, market=' + market + ', variant flag=' + variantIdEnabled, async () => {
      const { answer, calls } = await read([offer('522'), offer()], {
        args: { productUrl: pin, market, limit: 1 }, deps: { variantIdEnabled },
      });
      assert.equal(calls[0].product_url, pin);
      assert.equal('variant_id' in calls[0], false, 'an ID on the initial call would bypass URL resolution');
      assert.equal(answer.metadata.offer_count, 1);
      assert.equal(answer.best_offer.value.price, 19.99);
      assert.equal(answer.signals[0].value.in_stock, false);
    });
  }
}

for (const [name, row] of [
  ['sibling', offer('522')],
  ['fallback', offer('411', { source: { variant_match: 'fallback', variant_id: '411' } })],
  ['conflicting cart', offer('411', { execution_spec: { cart_url: 'https://shop.invalid/cart/522:1', variant_id: '411' } })],
  ['sibling cart', offer('411', { execution_spec: { variant_id: '522' } })],
  ['sibling checkout item', offer('411', { source: {}, internal_checkout_items: [item('522')] })],
  ['matching cart and conflicting source', offer('522', { execution_spec: { variant_id: '411' } })],
  ['mixed checkout items', offer('411', { internal_checkout_items: [item('411'), item('522')] })],
  ['sibling PDP', offer('411', { execution_spec: { pdp_url: url + '?variant=522' } })],
  ['sibling canonical URL', offer('411', { source: { variant_id: '411', variant_match: 'exact', canonical_url: url + '?variant=522' } })],
]) {
  test('pinned URL rejects ' + name + ' before live reads', async () => {
    let reads = 0;
    const { answer } = await read([row], {
      args: { product_url: pin, market: 'US' }, deps: { readOffersLive: async () => { reads++; } },
    });
    assert.equal(reads, 0);
    assert.equal(answer.metadata.reason, 'variant_not_offered');
    assert.equal(answer.best_offer, null);
    assert.deepEqual(answer.signals, []);
  });
}

for (const query of ['variant=', 'variant=411&Variant=522', 'variant=411&selling_plan=5',
  'variant=%00', 'variant=%ZZ', 'variant=default', 'variant=%FF']) {
  test('malformed or ambiguous URL refused before fetch ' + query, async () => {
    const { answer, calls } = await read([offer()], { args: { product_url: url + '?' + query } });
    assert.equal(calls.length, 0);
    assert.equal(answer.metadata.reason, 'product_url_invalid');
    assert.equal(answer.best_offer, null);
  });
}

test('repeated equivalent pins, escaped key and tracking still select exact internal checkout', async () => {
  const exact = offer('411', { source: {}, internal_checkout_items: [item('411')] });
  const { answer } = await read([offer('522'), exact], {
    args: { product_url: url + '?%76ariant=411&variant=411&utm_source=radio#reviews' },
  });
  assert.equal(answer.metadata.offer_count, 1);
  assert.equal(answer.best_offer.value.price, 19.99);
});

test('a conflicting resolved SKU is rejected even when the offer itself matches the URL', async () => {
  const { answer } = await read([offer()], { sku: '522' });
  assert.equal(answer.best_offer, null);
  assert.equal(answer.metadata.reason, 'variant_not_offered');
});

test('a conflicting GTIN resolution cannot override a URL selection', async () => {
  const { answer } = await read([offer('522')], {
    args: { product_url: pin, gtin: '036000291452' }, sku: '522', resolution: { by: 'gtin', status: 'resolved' },
  });
  assert.equal(answer.best_offer, null);
});

test('a verified read cannot switch to a different price-bearing variant', async () => {
  const { answer } = await read([offer()], {
    args: { product_url: pin, market: 'US' },
    deps: { readOffersLive: async () => ({ offers: [offer('522')] }) },
  });
  assert.equal(answer.best_offer, null);
  assert.equal(answer.metadata.reason, 'variant_not_offered');
});

test('product ID precedence and disabled partner input bypass URL parsing', async () => {
  for (const partnerOn of [false, true]) {
    const { answer, calls } = await read([offer('522')], {
      args: { product_id: product, product_url: url + '?variant=' },
      deps: { partnerInputEnabled: () => partnerOn },
    });
    assert.equal(answer.metadata.offer_count, 1);
    assert.equal(calls[0].product_url, undefined);
  }
});

test('plain product URL still permits a product-level offer', async () => {
  const { answer } = await read([offer('522', { source: {} })], { args: { product_url: url } });
  assert.equal(answer.metadata.offer_count, 1);
});

test('resolved URL with SKU cannot admit a sibling even without URL pin', async () => {
  const { answer } = await read([offer('522')], { args: { product_url: url }, sku: '411' });
  assert.equal(answer.metadata.offer_count, 0);
});

test('URL option survives cart verification as a by-ID request without replaying the URL', async () => {
  const id = '43734829564039';
  const row = offer(id, { requires_live_verification: { lookup_variant_id: id } });
  const { calls } = await read([row], {
    args: { product_url: url + '?variant=' + id, market: 'US' },
    deps: {
      liveCartMode: () => 'on',
      liveVerificationSecret: () => 'x'.repeat(40),
      readOffersLive: async ([o]) => ({ offers: [{ ...o, live_read: {
        status: 'verified', variant_id: id, host: 'shop.invalid', handle: 'serum',
        currency: 'USD', amount: 1.23, available: true,
      } }] }),
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].product_id, product);
  assert.equal(calls[1].variant_id, id);
  assert.equal(calls[1].product_url, undefined);
});

test('unresolved URL can only serve exact same-store offers before and after merchant reads', async () => {
  const own = offer('411', { merchant_domain: 'shop.invalid', product_url: pin });
  const candidates = [
    offer('522', { merchant_domain: 'shop.invalid' }),
    offer('411', { merchant_domain: 'elsewhere.invalid' }),
    offer('411', { merchant_domain: 'shop.invalid', product_url: 'https://elsewhere.invalid/page' }),
    own,
  ];
  const liveLane = {
    mode: () => 'on', doorCall: () => ({ synthetic: false, startedAtMs: 1 }),
    observe: () => {}, serve: async () => ({ offers: candidates }), remainingBudgetMs: () => 500,
  };
  for (const switchAfterRead of [false, true]) {
    const seen = [];
    const { answer } = await read([], {
      args: { product_url: pin, market: 'US', limit: 1 }, resolution: { by: 'product_url', status: 'unresolved' },
      deps: {
        liveLane, readOffersLive: async (rows) => {
          seen.push(...rows);
          return { offers: switchAfterRead ? [candidates[0]] : rows };
        },
      },
    });
    assert.deepEqual(seen, [own]);
    assert.equal(answer.metadata.offer_count, switchAfterRead ? 0 : 1);
    assert.equal(answer.metadata.live_lane.added_offers_count, switchAfterRead ? 0 : 1);
  }
});

for (const query of ['sku=', 'sku=411&SKU=522', 'sku=411&variant=522', 'variant=411&%73ku=411',
  'sku=%FF', 'sku=411&selling_plan=5', 'sku=411%26variant%3D522']) {
  test('ambiguous SKU selector never reaches resolution: ' + query, async () => {
    const { answer, calls } = await read([offer()], { args: { product_url: url + '?' + query, market: 'US' } });
    assert.equal(calls.length, 0);
    assert.equal(answer.metadata.reason, 'product_url_invalid');
  });
}

for (const sku of ['411', '123456789012345678901', '12345678901234567890123456789012']) {
  test('preserve the full SKU selector before limiting offers: ' + sku.length + ' digits', async () => {
    const pdp = 'https://tenant.myshopline.com/products/serum';
    const selected = pdp + '?sku=' + sku;
    const rows = [sku.slice(0, -1) + '9', sku].map(id => {
      const row = offer(id);
      row.source.canonical_url = pdp + '?sku=' + id;
      return row;
    });
    const seen = [];
    const { answer } = await read(rows, {
      args: { product_url: selected, market: 'US', limit: 1 },
      deps: { readOffersLive: async offers => { seen.push(...offers); return { offers }; } },
    });
    assert.deepEqual(seen, [rows[1]]);
    assert.equal(answer.metadata.offer_count, 1);
  });
}

for (const [label, change] of [
  ['seller', o => { o.source.canonical_url = 'https://elsewhere.invalid/products/serum?sku=411'; }],
  ['page', o => { o.source.canonical_url = url + '-other?variant=411'; }],
  ['domain', o => { o.merchant_domain = 'other.invalid'; }],
  ['selector', o => { o.source.destination_url = url + '?sku=522'; }],
  ['mixed destination', o => { o.destination_url = pin + '&sku=522'; }],
  ['lookup', o => { o.source.live_lookup_variant_id = '522'; }],
  ['unproved seller option', o => { o.source.retailer_variant_id = '522'; }],
  ['array cart ID', o => { o.execution_spec = { variant_id: ['411'] }; }],
  ['invalid type', o => { o.source.live_lookup_variant_id = ['411']; }],
]) {
  test('pinned URL refuses conflicting ' + label + ' before reads and at projection', async () => {
    for (const late of [false, true]) {
      const row = offer();
      if (!late) change(row);
      let reads = 0;
      const { answer } = await read([row], {
        args: { product_url: url + '?sku=411', market: 'US' },
        deps: { readOffersLive: async rows => { reads++; change(rows[0]); return { offers: rows }; } },
      });
      assert.equal(reads, Number(late));
      assert.equal(answer.best_offer, null);
      assert.deepEqual(answer.signals, []);
    }
  });
}

test('late seller-policy mutation and conflicting link cannot bypass the last selection check', async () => {
  for (const link of [false, true]) {
    const get = makeGetOffers({
      partnerInputEnabled: () => true,
      fetchOffers: async () => mapOffersResolveResponse({
        input: { product_id: product }, subject_resolution: resolved, offers: [offer()],
      }),
    });
    const result = await get({ product_url: pin, market: 'US' }, {
      checkSellerOffers: async ([row]) => {
        if (link) return new Map([[row, { reason: 'blocked', url: url + '?sku=522' }]]);
        row.source.destination_url = url + '?sku=522';
        return new Map();
      },
    });
    assert.equal(result.metadata.offer_count, 0);
    assert.deepEqual(result.signals, []);
  }
});

const jsonId = '4112345678';
const jsonPin = url + '?variant=' + jsonId;
const foreignId = 'https://other.invalid/products/serum?variant=' + jsonId + '#offer';
for (const [label, change] of [
  ['source domain', row => { row.source.domain = 'elsewhere.invalid'; }],
  ['only a domain', row => { delete row.source.canonical_url; row.source.domain = 'elsewhere.invalid'; }],
  ['source option', row => { row.source.variant_id = foreignId; }],
  ['other path', row => { row.source.variant_id = jsonPin.replace('serum', 'other'); }],
  ['lookup', row => { row.source.live_lookup_variant_id = foreignId; }],
  ['mixed selectors', row => { row.source.variant_id = jsonPin + '&sku=5221234567'; }],
  ['execution', row => { row.execution_spec = { variant_id: foreignId }; }],
  ['item', row => { row.internal_checkout_items = [item(foreignId)]; }],
  ['option list', row => { row.variants = [{ variant_id: foreignId }]; }],
  ['verification', row => { row.live_read = { status: 'verified', variant_id: foreignId }; }],
  ['relative ID', row => { row.source.variant_id = '//other.invalid/products/serum?variant=' + jsonId; }],
]) {
  test('same numeric SKU cannot mask a conflicting listing in ' + label, async () => {
    for (const late of [false, true]) {
      const row = offer(jsonId);
      if (!late) change(row);
      let reads = 0;
      const { answer } = await read([row], {
        args: { product_url: jsonPin, market: 'US' },
        deps: { readOffersLive: async rows => { reads++; change(rows[0]); return { offers: rows }; } },
      });
      assert.equal(reads, Number(late));
      assert.equal(answer.best_offer, null);
      assert.deepEqual(answer.signals, []);
    }
  });
}

test('same-page JSON-LD IDs and a blank cart ID with an exact permalink are valid', async () => {
  for (const reference of [jsonPin + '#offer', '/products/serum?variant=' + jsonId + '#offer']) {
    const row = offer(jsonId, { execution_spec: { variant_id: '', cart_url: 'https://shop.invalid/cart/' + jsonId + ':1' } });
    row.source.domain = 'shop.invalid';
    row.source.variant_id = reference;
    const { answer } = await read([row], { args: { product_url: jsonPin, market: 'US' } });
    assert.equal(answer.metadata.offer_count, 1);
  }
});
