// The loopback-only network guard goes first, so nothing below can reach a real host.
require('./agent_readiness_eval/_net_guard.cjs');

// FEWER LIMITS ON BEAUTY (src/services/beautyFewerLimits.js, SEARCH_BEAUTY_FEWER_LIMITS, default off). Names are placeholders.
const assert = require('node:assert/strict');
const test = require('node:test');

process.env.NODE_ENV = 'test';
const FLAG = 'SEARCH_BEAUTY_FEWER_LIMITS';
delete process.env[FLAG];

const { inferBeautyMainlineIntent, isBeautyProductContraindicatedForQuery, polishBeautyProductRankingForDisplay, beautyQueryHasAcneOilControlIntent, scoreBeautyExternalSeedProduct } = require('../src/server')._debug;
const { fewerLimits, packAsked, packOf, packScore } = require('../src/services/beautyFewerLimits');

const on = (run) => { process.env[FLAG] = '1'; try { return run(); } finally { delete process.env[FLAG]; } };
const item = (title, type = '') => ({ product_id: title, title, product_type: type, description: title });
const page = (query, titles) => polishBeautyProductRankingForDisplay(titles.map((title) => item(title)), query, 20).map(({ title }) => title);
const hidden = (query, title, type) => isBeautyProductContraindicatedForQuery(item(title, type), query, inferBeautyMainlineIntent(query));
const families = (query) => inferBeautyMainlineIntent(query).families;

test('only the exact value 1 turns it on, and it is read on every call', () => {
  for (const value of [undefined, '', '0', 'true', 'on', '2']) assert.equal(fewerLimits({ [FLAG]: value }), false, String(value));
  assert.equal(fewerLimits({ [FLAG]: '1' }), true);
  assert.equal(on(() => fewerLimits()), true);
  assert.equal(fewerLimits(), false);
});

const POLISH = ['Amber Nail Polish', 'Birch Nail Polish', 'Cedar Nail Polish', 'Dune Nail Polish'];

test('sets, minis, refills and jumbos: hidden today, last on the page with the setting on', () => {
  const packs = ['Ember Nail Polish Set', 'Fern Nail Polish Duo', 'Grove Mini Nail Polish', 'Heath Nail Polish Refill', 'Iris Jumbo Nail Polish', 'Juniper Nail Polish Pack of 3', 'Kelp 4-Piece Nail Polish Collection'];
  assert.deepEqual(page('red nail polish', [...packs, ...POLISH]), POLISH);
  assert.deepEqual(on(() => page('red nail polish', [...packs, ...POLISH])), [...POLISH, ...packs]);
});

test('a small amount, a number of pads and an eyeshadow trio are no reason to move a product', () => {
  const same = ['Amber Lip Gloss 0.33 oz', 'Birch Liquid Eyeliner 1 ml', 'Cedar Toner Pads 60 Count', 'Dune Sheet Mask 5 pcs', 'Dune Perfume Oil 24 pcs', 'Ember Eyeshadow Duo', 'Fern Eyeshadow Trio', 'Grove Lip Tint 8 ml', 'Heath Glow Collection Blush'];
  for (const title of same) assert.equal(packOf(item(title)).any, false, title);
  assert.deepEqual(on(() => page('makeup', ['Zinnia Makeup Set', ...same])), [...same, 'Zinnia Makeup Set']);
  assert.equal(page('makeup', [...same, ...POLISH]).includes('Amber Lip Gloss 0.33 oz'), false);
});

test('a set, a mini or a refill comes first where it is asked for, and only if it is of the thing asked for', () => {
  const rest = ['Amber Nail Polish', 'Birch Manicure Set', 'Cedar Mini Nail Polish'];
  assert.deepEqual(on(() => page('nail polish set', [...rest, 'Dune Nail Polish Set', 'Ember Nail Polish Kit', 'Fern Nail Polishes Pack of 4'])),
    ['Dune Nail Polish Set', 'Ember Nail Polish Kit', 'Fern Nail Polishes Pack of 4', 'Amber Nail Polish', 'Birch Manicure Set', 'Cedar Mini Nail Polish']);
  assert.deepEqual(on(() => page('mini perfume', ['Amber Perfume 100 ml', 'Birch Perfume 2ML', 'Cedar Perfume Set', 'Dune Travel Perfume'])),
    ['Dune Travel Perfume', 'Birch Perfume 2ML', 'Amber Perfume 100 ml', 'Cedar Perfume Set'], 'a name that says travel goes before a small bottle');
  assert.deepEqual(on(() => page('foundation refill', ['Amber Foundation', 'Birch Foundation Refill', 'Cedar Powder Refill', 'Dune Foundation Refills'])),
    ['Birch Foundation Refill', 'Dune Foundation Refills', 'Amber Foundation', 'Cedar Powder Refill']);
  assert.deepEqual(on(() => page('soap refill', ['Amber Soap', 'Birch Soap Refill'])), ['Birch Soap Refill', 'Amber Soap'], 'a page of two is ordered too');
});

test('a refill is no big size, and what is both a mini and a set goes first where both are asked for', () => {
  assert.deepEqual(on(() => page('family size sunscreen', ['Amber Sunscreen Refill', 'Birch Sunscreen', 'Cedar Jumbo Sunscreen', 'Dune Sunscreen Family Size'])),
    ['Cedar Jumbo Sunscreen', 'Dune Sunscreen Family Size', 'Birch Sunscreen', 'Amber Sunscreen Refill']);
  assert.deepEqual(on(() => page('mini perfume set', ['Amber Perfume', 'Birch Perfume Set', 'Cedar Perfume 5 ml', 'Dune Mini Perfume', 'Ember Mini Perfume Set'])),
    ['Ember Mini Perfume Set', 'Birch Perfume Set', 'Dune Mini Perfume', 'Cedar Perfume 5 ml', 'Amber Perfume']);
});

test('what stands after "for" is not needed in the name, but a set that has it too goes first', () => {
  assert.deepEqual(on(() => page('skincare gift set for men', ['Amber Skincare Cream', 'Birch Skincare Set', 'Cedar Skincare Set for Men', 'Dune Shaving Set'])),
    ['Cedar Skincare Set for Men', 'Birch Skincare Set', 'Amber Skincare Cream', 'Dune Shaving Set']);
});

test('a kit, a trio or a routine goes last in a search for face care, where it is hidden today, and keeps its place elsewhere', () => {
  const kits = ['Amber Face Cream Trio', 'Birch Daily Face Routine with Cream', 'Cedar Cream Kit'];
  for (const title of kits) assert.equal(hidden('cream for redness', title), true, title);
  for (const title of kits) assert.equal(on(() => hidden('cream for redness', title)), false, title);
  assert.deepEqual(on(() => page('cream for redness', [...kits, 'Dune Face Cream', 'Ember Face Cream'])), ['Dune Face Cream', 'Ember Face Cream', ...kits]);
  assert.deepEqual(on(() => page('blush', ['Amber Blush Trio', 'Birch Blush', 'Cedar Blush Set'])), ['Amber Blush Trio', 'Birch Blush', 'Cedar Blush Set']);
});

test('the score: more for the mini, the set or the refill that is asked for, a little less for one that is not', () => {
  for (const [query, title, points] of [
    ['mini perfume', 'Amber Mini Perfume', 12], ['mini perfume', 'Birch Perfume 2 ml', 12], ['mini perfume', 'Cedar Perfume 100 ml', 0], ['perfume', 'Birch Perfume 2 ml', 0],
    ['perfume', 'Amber Mini Perfume', -8], ['perfume set', 'Dune Perfume Set', 12], ['soap refill', 'Ember Soap Refill', 12], ['mini perfume', 'Dune Perfume Set 5 ml', -8],
  ]) assert.equal(packScore(item(title), query), points, `${query}: ${title}`);
  const score = (query, title) => scoreBeautyExternalSeedProduct({ product: item(title), queryText: query, intent: inferBeautyMainlineIntent(query), normalizedQuery: query, queryTokens: query.split(' ') }).score;
  for (const [query, title, more] of [['face cream set', 'Amber Face Cream Set', 20], ['face cream', 'Birch Face Cream 10 ml', 7], ['face cream', 'Cedar Face Cream', 0]]) {
    assert.equal(on(() => score(query, title)) - score(query, title), more, `${query}: ${title}`);
  }
});

test('what a search asks for beside the product', () => {
  const asked = (query) => Object.entries(packAsked(query)).filter(([, value]) => value === true).map(([kind]) => kind).join();
  for (const [query, kinds] of [
    ['nail polish set', 'multi_pack'], ['skincare gift box', 'multi_pack'], ['makeup brush kit', 'multi_pack'], ['travel size shampoo', 'travel_size'], ['mini lipstick', 'travel_size'], ['旅行装 面霜', 'travel_size'],
    ['soap refill', 'refill'], ['refillable lipstick', 'refill'], ['full size mascara', 'jumbo'], ['large bottle shampoo', 'jumbo'], ['mini perfume set', 'travel_size,multi_pack'],
    ['large pore minimizer', ''], ['big hair volume spray', ''], ['serum for combo skin', ''], ['full coverage foundation', ''], ['setting spray', ''],
  ]) assert.equal(asked(query), kinds, query);
});

test('a product that names the kind asked for stays: a serum sunscreen for "sunscreen"', () => {
  for (const [query, title] of [
    ['sunscreen for oily skin', 'Amber Serum Sunscreen SPF 50'], ['mineral sunscreen for sensitive skin', 'Birch Sun Serum'], ['moisturizer for dry skin', 'Cedar Moisturizer with Niacinamide'],
    ['night cream for dry skin', 'Dune Night Cream with Niacinamide'], ['serum for dry skin', 'Fern Capsule Serum'],
  ]) {
    assert.equal(hidden(query, title), true, `today: ${query}: ${title}`);
    assert.equal(on(() => hidden(query, title)), false, `${query}: ${title}`);
  }
  assert.equal(on(() => hidden('acne treatment', 'Ember Sulfur Mask')), false);
});

test('hand, body, eye and hair products, plain serums, oils and masks stay out of face searches, as today', () => {
  for (const [query, title, type] of [
    ['cream for redness', 'Amber Hand Cream'], ['cream for redness', 'Birch Body Cream'], ['moisturizer for dry skin', 'Cedar Eye Cream'], ['cream for redness', 'Dune Hair Cream'],
    ['moisturizer for dry skin', 'Ember Niacinamide Serum', 'Serum'], ['sunscreen for oily skin', 'Fern Hyaluronic Acid Essence'], ['moisturizer for dry skin', 'Grove Face Oil'],
    ['moisturizer for dry skin', 'Heath Sheet Mask'],
  ]) for (const state of [hidden, (...a) => on(() => hidden(...a))]) assert.equal(state(query, title, type), true, `${query}: ${title}`);
});

test('a dark spot is no acne; a spot treatment, an oily skin and acne beside dark spots still are', () => {
  for (const query of ['dark spot serum', 'serum for dark spots', 'age spot cream', 'sun spots', 'brown spot corrector']) {
    assert.equal(beautyQueryHasAcneOilControlIntent(query), true, `today: ${query}`);
    assert.equal(on(() => beautyQueryHasAcneOilControlIntent(query)), false, query);
  }
  for (const query of ['spot treatment', 'acne spot gel', 'dark spots and acne', 'oily skin dark spot serum']) assert.equal(on(() => beautyQueryHasAcneOilControlIntent(query)), true, query);
});

test('"repair" and "barrier" make no moisturizer of another product; alone or beside a cream they do', () => {
  for (const query of ['repair shampoo', 'bond repair conditioner', 'ceramide lipstick', 'barrier repair toner']) {
    assert.equal(families(query).includes('moisturizer'), true, `today: ${query}`);
    assert.equal(on(() => families(query)).includes('moisturizer'), false, query);
  }
  for (const query of ['barrier repair cream', 'skin barrier repair', 'ceramide moisturizer', 'moisturizer with cica', 'tinted moisturizer', 'moisturizer with spf 30']) assert.equal(on(() => families(query)).includes('moisturizer'), true, query);
});
