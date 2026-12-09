'use strict';

// THE LIVE LANE'S RANK RULE (src/services/liveLane/liveOfferRank.js): price first, only among proven offers.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rankLiveOffers, OUTLIER_RATIO, MIN_FOR_MEDIAN } = require('../src/services/liveLane/liveOfferRank');

const M = { marketCurrency: 'USD' };
// A settled offer: rules settled the pair, the admission would show the seller, in stock, USD.
const settled = (price, more = {}) => ({ verdict: 'confirmed', reasons: ['rules:gtin'], in_stock: true, currency: 'USD',
  price, admission_show: true, admission_reason: 'live_checks_passed', ...more });
// A model-only offer: the judge said likely, no rule settled it.
const model = (price, more = {}) => ({ verdict: 'likely', reasons: ['matcher:same'], in_stock: true, currency: 'USD',
  price, admission_show: true, ...more });
const order = (r) => r.order.map((o) => o.index);
const tiers = (r) => r.order.map((o) => [o.index, o.tier, o.low_price]);

test('settled offers rank by price, cheapest first', () => {
  const r = rankLiveOffers([settled(30), settled(22), settled(25)], M);
  assert.deepEqual(order(r), [1, 2, 0]);
  assert.deepEqual(r.order.map((o) => o.tier), ['settled', 'settled', 'settled']);
  assert.equal(r.counts.first_tier, 'settled');
});

test('a settled offer ranks above every model offer whatever the prices', () => {
  const r = rankLiveOffers([model(19), settled(29), model(20)], M);
  assert.deepEqual(order(r), [1, 0, 2]);
  assert.deepEqual(r.counts.tiers, { settled: 1, model: 2, outlier_low: 0 });
});

test('rules:text settles too; a confirmed verdict with no rule reason is model only', () => {
  const r = rankLiveOffers([settled(30, { verdict: 'confirmed', reasons: ['matcher:same'] }), settled(31, { reasons: ['rules:text'] })], M);
  assert.deepEqual(tiers(r), [[1, 'settled', false], [0, 'model', false]]);
});

test('a settled pair from a seller the admission did not read is model only', () => {
  for (const more of [{ admission_show: undefined }, { admission_show: null }, { admission_show: 'true' }]) {
    const r = rankLiveOffers([settled(20, more), settled(25)], M);
    assert.deepEqual(tiers(r), [[1, 'settled', false], [0, 'model', false]], JSON.stringify(more));
  }
});

test('a seller the admission read and would NOT show is out, settled or model (owner: "Drop it")', () => {
  const r = rankLiveOffers([settled(20, { admission_show: false }), model(21, { admission_show: false }), model(25)], M);
  assert.deepEqual(order(r), [2]);
  assert.deepEqual(r.counts.out, { seller_not_shown: 2 });
});

test('out: not matched, not in stock, stock unknown, wrong currency, no price, stopped seller', () => {
  const r = rankLiveOffers([
    settled(20, { verdict: 'not_shown' }),
    settled(20, { in_stock: false }),
    settled(20, { in_stock: null }),
    settled(20, { currency: 'CAD' }),
    settled(null),
    settled(0),
    settled(Number.NaN),
    settled('20'),
    settled(20, { admission_reason: 'excluded' }),
    settled(20, { admission_reason: 'held' }),
    settled(20, { admission_reason: 'withdrawn' }),
    null,
    settled(20, { admission_show: false, admission_reason: 'live_check_failed' }),
    settled(26),
  ], M);
  assert.deepEqual(order(r), [13]);
  assert.deepEqual(r.counts.out, { not_matched: 1, not_in_stock: 1, stock_unknown: 1, currency_wrong: 1, price_missing: 4,
    seller_stopped: 3, not_an_offer: 1, seller_not_shown: 1 });
  assert.equal(r.counts.candidates, 14);
  assert.equal(r.counts.offered, 1);
});

test('no market currency: nothing is offered', () => {
  const r = rankLiveOffers([settled(20)], {});
  assert.deepEqual(r.order, []);
  assert.deepEqual(r.counts.out, { currency_wrong: 1 });
  assert.equal(r.counts.first_tier, null);
});

test('a low MODEL offer drops below every tier; a low SETTLED offer keeps its tier, flagged (owner: "Keep its tier")', () => {
  assert.equal(OUTLIER_RATIO, 0.5);
  assert.equal(MIN_FOR_MEDIAN, 3);
  // 2 settled, no reference -> the median of all five offered: 9, 10, 28, 30, 32 -> 28; floor 14.
  const r = rankLiveOffers([settled(9), model(30), settled(28), model(32), model(10)], M);
  assert.deepEqual(tiers(r), [[0, 'settled', true], [2, 'settled', false], [1, 'model', false], [3, 'model', false],
    [4, 'outlier_low', true]]);
  assert.equal(r.counts.outlier_reference, 'all_median');
  assert.equal(r.counts.settled_low_price, 1);
  assert.deepEqual(r.counts.tiers, { settled: 2, model: 2, outlier_low: 1 });
  assert.equal(r.counts.first_tier, 'settled');
  assert.equal(r.counts.first_low_price, true);
});

test('low edge: exactly half the reference is not low', () => {
  const r = rankLiveOffers([settled(15), settled(30), settled(40), model(15)], M); // settled median 30, floor 15
  assert.deepEqual(tiers(r), [[0, 'settled', false], [1, 'settled', false], [2, 'settled', false], [3, 'model', false]]);
  assert.equal(r.counts.outlier_reference, 'settled_median');
});

test('three or more settled offers set the reference: cheap model pairs cannot pull it down', () => {
  // settled 30, 31, 32 -> 31, floor 15.5: every model pair at 10-12 is low. Over all six the median would be 21
  // (floor 10.5) and only the 10 would be.
  const r = rankLiveOffers([model(10), model(11), model(12), settled(30), settled(31), settled(32)], M);
  assert.equal(r.counts.outlier_reference, 'settled_median');
  assert.deepEqual(r.counts.tiers, { settled: 3, model: 0, outlier_low: 3 });
  assert.deepEqual(order(r), [3, 4, 5, 0, 1, 2]);
});

test('only offered prices make the reference: a refused offer cannot pull it down', () => {
  // settled offered 29, 30, 31 -> 30, floor 15: model 12 is low. The refused 1.00 offers are not in it.
  const r = rankLiveOffers([settled(1, { in_stock: false }), settled(1, { currency: 'EUR' }), settled(1, { admission_show: false }),
    settled(30), settled(31), settled(29), model(12)], M);
  assert.deepEqual(tiers(r), [[5, 'settled', false], [3, 'settled', false], [4, 'settled', false], [6, 'outlier_low', true]]);
});

test('fewer than three settled: the given reference first (market currency only), then all offered, then none', () => {
  const ref = { ...M, referencePrice: 40, referenceCurrency: 'USD' };
  // 2 settled + 2 model = 4 offered: the reference (40, floor 20) wins over the all-offered median.
  let r = rankLiveOffers([model(12), settled(35), settled(36), model(25)], ref);
  assert.equal(r.counts.outlier_reference, 'reference');
  assert.deepEqual(tiers(r), [[1, 'settled', false], [2, 'settled', false], [3, 'model', false], [0, 'outlier_low', true]]);
  // the reference in another currency is not used: all offered (12, 25, 35, 36 -> 30, floor 15).
  r = rankLiveOffers([model(12), settled(35), settled(36), model(25)], { ...ref, referenceCurrency: 'GBP' });
  assert.equal(r.counts.outlier_reference, 'all_median');
  assert.deepEqual(tiers(r).at(-1), [0, 'outlier_low', true]);
  // two offered and no reference: nothing is low.
  r = rankLiveOffers([model(12), settled(35)], M);
  assert.equal(r.counts.outlier_reference, 'none');
  assert.deepEqual(tiers(r), [[1, 'settled', false], [0, 'model', false]]);
  assert.equal(r.counts.first_low_price, false);
});

test('equal prices: confirmed before likely, then the lane\'s order', () => {
  const r = rankLiveOffers([model(20), model(20, { verdict: 'confirmed' }), model(20), model(20, { verdict: 'confirmed' })], M);
  assert.deepEqual(order(r), [1, 3, 0, 2]);
});

test('pure: the input is not changed, and the same input gives the same answer', () => {
  const input = [model(19), settled(29), settled(9), settled(31)];
  const before = JSON.stringify(input);
  const a = rankLiveOffers(input, M);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(rankLiveOffers(input, M), a);
});

test('not an array: an empty answer, never a throw', () => {
  for (const v of [undefined, null, {}, 'x']) {
    const r = rankLiveOffers(v, M);
    assert.deepEqual(r.order, []);
    assert.equal(r.counts.candidates, 0);
    assert.equal(r.counts.first_low_price, null);
  }
});

test('the answer carries indexes and codes only: no price, currency or seller', () => {
  const r = rankLiveOffers([settled(23.45, { host: 'zq-store.invalid' }), model(27.5)], M);
  const text = JSON.stringify(r);
  for (const v of ['23.45', '27.5', 'USD', 'zq-store']) assert.equal(text.includes(v), false, v);
});

test('price unit: major units, as the door\'s majorUnitsOf produces them from a store\'s minor-unit amount', () => {
  const { majorUnitsOf } = require('../src/services/merchantVariantSource');
  const usd = (minor) => majorUnitsOf({ amount: minor, currency: 'USD' }).amount;
  assert.equal(usd(2450), 24.5);
  const r = rankLiveOffers([settled(usd(2500)), settled(usd(2450)), settled(usd(2600))], M);
  assert.deepEqual(order(r), [1, 0, 2]);
  // A zero-exponent currency is the same number in both units; a three-exponent one is not.
  assert.equal(majorUnitsOf({ amount: 3200, currency: 'JPY' }).amount, 3200);
  assert.equal(majorUnitsOf({ amount: 3200, currency: 'KWD' }).amount, 3.2);
});

test('the module reads nothing: no require, no env, no clock', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/liveLane/liveOfferRank.js'), 'utf8');
  assert.equal(/require\(/.test(src), false);
  assert.equal(/process\.|Date\.|Math\.random/.test(src), false);
});
