'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readPromotion, promotionNotice } = require('../src/services/agenpazPromotion');

const shipping = { kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive', restrictions: ['region'] };
const sample = { status: 'conditional', checkout_verified: false, currency: 'USD', offers: [shipping] };
const withOffer = offer => ({ ...sample, offers: [offer] });

test('all supported kinds and restrictions are bounded data, copied without seller text', () => {
  const fixture = require('../contracts/agenpaz-promotion-v1.json');
  assert.deepEqual(readPromotion(fixture, 'USD'), fixture);
  const restrictions = ['code', 'first_order', 'member', 'payment', 'subscription',
    'region', 'exclusions', 'limited_time', 'noncash', 'up_to'];
  for (const kind of ['free_shipping', 'shipping_discount', 'percent_off', 'amount_off', 'quantity',
    'bundle', 'bogo', 'gift', 'coupon', 'member', 'cashback']) {
    const value = withOffer({ kind, restrictions });
    const result = readPromotion(value, 'USD');
    assert.deepEqual(result, value);
    assert.notEqual(result.offers[0].restrictions, restrictions);
  }
  const bounds = { kind: 'quantity', threshold_minor: 1e9, boundary: 'unknown',
    minimum_quantity: 10000, percent_bps: 10000, amount_minor: 1e9 };
  for (const currency of ['USD', 'CAD', 'JPY', 'HKD']) {
    const value = { ...sample, currency, offers: Array(8).fill(bounds) };
    assert.deepEqual(readPromotion(value, currency), value);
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

test('hosted notices keep threshold boundaries and qualifications explicit', () => {
  const notice = offer => promotionNotice(withOffer(offer), 'USD').promotion_notice;
  assert.match(notice(shipping), /advertises free shipping .*\$59\.00 or more, select regions/);
  assert.match(notice(shipping), /Discounts, destination and delivery method .* Unconfirmed at checkout\./);
  assert.match(notice({ ...shipping, boundary: 'exclusive' }), /over \$59\.00/);
  assert.match(notice({ ...shipping, boundary: 'unknown' }), /exact cutoff unconfirmed/);
  assert.match(notice({ kind: 'percent_off', percent_bps: 1250, minimum_quantity: 3, restrictions: ['code'] }),
    /12\.5% off .*minimum quantity 3, code required/);
  assert.match(notice({ kind: 'amount_off', amount_minor: 5 }), /\$0\.05 off/);
  for (const offer of [{ kind: 'gift' }, { kind: 'cashback' }, { kind: 'percent_off', restrictions: ['up_to'] },
    { kind: 'amount_off', restrictions: ['noncash'] }]) {
    assert.doesNotMatch(notice({ ...offer, amount_minor: 550, percent_bps: 1000 }), /\$|%/);
  }
  assert.deepEqual(promotionNotice(sample, 'JPY'), {});
  assert.deepEqual(promotionNotice({ ...sample, currency: 'JPY' }, 'JPY'), {});
});

test('a pre-discount gap never suggests changing a cart or promises shipping at the boundary', () => {
  const notice = (value, boundary = 'inclusive', extra = {}) => promotionNotice(withOffer({
    kind: 'free_shipping', threshold_minor: 5900, boundary, ...extra,
  }), 'USD', value).promotion_notice;
  assert.match(notice(5500), /\$4\.00 below that minimum before discounts/);
  assert.match(notice(5899), /\$0\.01 below/);
  assert.match(notice(5900, 'exclusive'), /\$0\.01 below/);
  for (const text of [notice(5900), notice(5901), notice(5900, 'unknown'), notice(5500, 'unknown'),
    notice(5500, 'inclusive', { restrictions: ['exclusions'] }), notice(5500, 'inclusive', { restrictions: ['region'] }),
    notice(NaN), notice(null)]) {
    assert.doesNotMatch(text, /below|qualif(y|ied)|add /i);
    assert.match(text, /Unconfirmed/);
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
