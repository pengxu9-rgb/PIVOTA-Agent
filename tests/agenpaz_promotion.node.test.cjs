'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readPromotion, promotionFields, GUIDANCE, readCartCheck, cartCheckFields, explainedCartCheckFields,
  CART_CHECK_NOTES } = require('../src/services/agenpazPromotion');

const shipping = { kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive', restrictions: ['region'] };
const sample = { status: 'conditional', checkout_verified: false, currency: 'USD', offers: [shipping] };
const withOffer = offer => ({ ...sample, offers: [offer] });

test('all supported kinds and restrictions are bounded data, copied without seller text', () => {
  const fixture = require('../contracts/agenpaz-promotion-v1.json');
  assert.deepEqual(readPromotion(fixture, 'USD'), fixture);
  const restrictions = ['code', 'first_order', 'member', 'payment', 'subscription',
    'region', 'exclusions', 'limited_time', 'noncash', 'up_to'];
  for (const fields of [
    { kind: 'free_shipping' }, { kind: 'shipping_discount' }, { kind: 'percent_off', percent_bps: 1500 },
    { kind: 'amount_off', amount_minor: 500 }, { kind: 'quantity', minimum_quantity: 4 },
    { kind: 'bundle', minimum_quantity: 3 }, { kind: 'bundle', percent_bps: 1000 },
    { kind: 'bogo' }, { kind: 'gift' }, { kind: 'coupon' }, { kind: 'member' },
    { kind: 'cashback', amount_minor: 100 }, { kind: 'cashback', percent_bps: 400 },
  ]) {
    const value = withOffer({ ...fields, restrictions });
    const result = readPromotion(value, 'USD');
    assert.deepEqual(result, value);
    assert.notEqual(result.offers[0].restrictions, restrictions);
  }
  const bounds = { kind: 'quantity', threshold_minor: 1e9, boundary: 'unknown', minimum_quantity: 10000 };
  for (const currency of ['USD', 'CAD', 'JPY', 'HKD']) {
    const value = { ...sample, currency, offers: Array.from({ length: 8 }, (_, i) => i % 2
      ? { ...bounds, percent_bps: 10000 - i + 1 } : { ...bounds, amount_minor: 1e9 - i }) };
    assert.deepEqual(readPromotion(value, currency), value);
  }
});

test('inconsistent benefits invalidate the entire optional block without thinning restrictions', () => {
  for (const offer of [
    { kind: 'percent_off' }, { kind: 'percent_off', amount_minor: 500 },
    { kind: 'amount_off', percent_bps: 1000 }, { kind: 'amount_off' },
    { kind: 'quantity', percent_bps: 1000 }, { kind: 'bundle' }, { kind: 'member', restrictions: ['code'] },
    { kind: 'shipping_discount', amount_minor: 100, percent_bps: 200 },
    { ...shipping, amount_minor: 500 }, { ...shipping, percent_bps: 10000 },
    { kind: 'gift' }, { kind: 'gift', restrictions: ['noncash'], amount_minor: 500 },
    { kind: 'cashback', restrictions: ['noncash'] }, { kind: 'cashback', percent_bps: 200 },
    { kind: 'cashback', restrictions: ['noncash'], percent_bps: 500, amount_minor: 100 },
  ]) {
    assert.deepEqual(promotionFields({ ...sample, offers: [shipping, offer] }, 'USD'), {});
  }
});

test('a malformed entry invalidates the entire promotion hint', () => {
  for (const value of [undefined, null, [], true, 'discount', {}, { ...sample, status: 'applied' },
    { ...sample, checkout_verified: true }, { ...sample, checkout_verified: 0 }, { ...sample, currency: 'CAD' },
    { ...sample, currency: 'usd' }, { ...sample, offers: [] }, { ...sample, offers: Array(9).fill(shipping) },
    { ...sample, offers: [shipping, { ...shipping, code: 'SECRET' }] },
    { ...sample, promotion_url: 'https://example.test/' }, { ...sample, offers: [null] }]) {
    assert.equal(readPromotion(value, 'USD'), null);
  }
  for (const offer of [{ kind: 'percent_off', percent_bps: 10001 }, { kind: 'percent_off', percent_bps: 1.2 },
    { kind: 'coupon', amount_minor: 1e9 + 1 }, { kind: 'coupon', amount_minor: true },
    { kind: 'quantity', minimum_quantity: 10001 }, { kind: 'quantity', minimum_quantity: 0 },
    { kind: 'free_shipping', threshold_minor: 1 }, { kind: 'gift', boundary: 'unknown' },
    { ...shipping, boundary: 'at_least' }, { ...shipping, threshold_minor: '5900' },
    { ...shipping, threshold_minor: -10 }, { ...shipping, threshold_minor: 1e9 + 1 },
    { ...shipping, restrictions: [] }, { ...shipping, restrictions: ['member', 'member'] },
    { ...shipping, restrictions: ['code', 'other'] }, { ...shipping, restrictions: ['toString'] },
    { ...shipping, restrictions: [null] }, { ...shipping, restrictions: 'code' },
    { kind: 'constructor' }, { kind: ['coupon'] }, { kind: 'cash' }, { kind: 'gift', html: '<img>' },
    JSON.parse('{"kind":"gift","__proto__":{"claimed":true}}')]) {
    assert.equal(readPromotion(withOffer(offer), 'USD'), null);
  }
});

test('only the MCP response carries conditional terms, including the unchanged guidance', () => {
  const fixture = require('../contracts/agenpaz-promotion-v1.json');
  assert.deepEqual(promotionFields(fixture, 'USD'), { promotion: fixture });
  assert.deepEqual(promotionFields(fixture, 'JPY'), {});
  assert.match(GUIDANCE, /Store promotions are conditional/);
  assert.match(GUIDANCE, /Check the final delivered total with the buyer/);
});

test('buyer assets have no binding for conditional notices, including responses from older instances', () => {
  const fs = require('node:fs');
  for (const file of ['selection/assets/select.js', 'basket/assets/basket.js', 'agenpas/assets/app.js']) {
    const js = fs.readFileSync(require.resolve('../src/' + file), 'utf8');
    assert.doesNotMatch(js, /promotion_notice|store advertises|below that minimum|unconfirmed at checkout/i);
  }
});

test('shared output contracts reject mixed evidence, duplicate qualifiers and raw codes', () => {
  const Ajv = require('ajv');
  const validate = new Ajv().compile(require('../contracts/agenpaz-promotion-v1.schema.json'));
  const preview = require('../contracts/agenpaz-promotion-v1.json');
  const review = require('../contracts/agenpaz-promotion-checkout-v1.json');
  assert.ok(validate(preview));
  assert.ok(validate(review));
  for (const invalid of [{ ...review, code: 'raw' }, { ...preview, checkout_verified: true },
    { ...preview, ...review }, withOffer({ kind: 'gift', restrictions: ['member', 'member'] }),
    withOffer({ kind: 'free_shipping', threshold_minor: 5900 }), withOffer({ kind: 'gift', title: 'free' })]) {
    assert.equal(validate(invalid), false);
  }
});

const picked = { variant_id: '123', quantity: 1, currency: 'USD', unit_price_minor: 2000 };
const checked = { status: 'checked', source: 'shopify_cart', variant_id: '123', quantity: 1, currency: 'USD',
  items_minor: 2000, discount_minor: 0, subtotal_minor: 2000, checked_at: '2026-01-02T03:04:05Z' };

test('a checked cart is told apart from an advertised offer and from an unchecked cart', () => {
  for (const [selection, value, note] of [
    [picked, checked, 'none'],
    [picked, require('../contracts/agenpaz-cart-check-v1.json'), 'applied'], // the backend's own output, field for field
    [{ ...picked, quantity: 4 }, { ...checked, quantity: 4, items_minor: 8000, discount_minor: 800, subtotal_minor: 7200 }, 'applied'],
  ]) {
    assert.deepEqual(readCartCheck(value, selection), value);
    assert.deepEqual(explainedCartCheckFields({ cart_check: value }, selection),
      { cart_check: { ...value, note: CART_CHECK_NOTES[note] } });
  }
  assert.deepEqual(explainedCartCheckFields({ cart_check: { status: 'not_checked' } }, picked),
    { cart_check: { status: 'not_checked', note: CART_CHECK_NOTES.not_checked } });
  assert.deepEqual(explainedCartCheckFields({}, picked), {});
  assert.match(CART_CHECK_NOTES.not_checked, /unknown/);
  assert.match(CART_CHECK_NOTES.applied, /not reserved/);
});

test('a check that is not of this item, or does not add up, is unknown', () => {
  for (const bad of [null, [], 'checked', true, {}, { ...checked, status: 'verified' }, { ...checked, source: 'page' },
    { ...checked, variant_id: '124' }, { ...checked, quantity: 2 }, { ...checked, currency: 'CAD' },
    { ...checked, items_minor: 1999, subtotal_minor: 1999 }, { ...checked, discount_minor: 300 },
    { ...checked, discount_minor: -1, subtotal_minor: 2001 }, { ...checked, discount_minor: 2000, subtotal_minor: 0 },
    { ...checked, discount_minor: '0' }, { ...checked, discount_minor: 0.5, subtotal_minor: 1999.5 },
    { ...checked, checked_at: 'today' }, { ...checked, checked_at: '2026-99-02T03:04:05Z' },
    { ...checked, code: 'SECRET' }, { ...checked, title: '<img>' }]) {
    assert.equal(readCartCheck(bad, picked), null);
    assert.deepEqual(cartCheckFields({ cart_check: bad }, picked), { cart_check: { status: 'not_checked' } });
  }
  const { checked_at: _, ...undated } = checked;
  assert.equal(readCartCheck(undated, picked), null);
});
