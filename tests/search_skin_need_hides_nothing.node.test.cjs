// The loopback-only network guard goes first, so nothing below can reach a real host.
require('./agent_readiness_eval/_net_guard.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.NODE_ENV = 'test';

const { inferBeautyMainlineIntent, isBeautyProductContraindicatedForQuery, polishBeautyProductRankingForDisplay } = require('../src/server')._debug;

const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');

// A skin need in the search (sensitive, dry, acne, redness ...) hides no product. What the buyer asks to
// leave out is still left out, and a product of the wrong type is still no answer.
const hidden = (query, product) => isBeautyProductContraindicatedForQuery(product, query, inferBeautyMainlineIntent(query));
const cream = (title, description = title) => ({ title, product_type: 'Moisturizer', description });

const RETINOL = cream('Retinol Night Cream', 'Face cream with 0.3% retinol.');
const ACID = cream('Lactic Acid Face Cream', 'Resurfacing, exfoliating cream with lactic acid.');
const ANTI_AGING = cream('Firming Anti-Aging Face Cream', 'Lifting cream for wrinkles.');
const PERFUMED = cream('Rose Face Cream', 'Ingredients: water, glycerin, parfum, linalool, limonene.');
const SCENTED = cream('Rose Scented Face Cream', 'Scented face cream.');
const PLUMPING = cream('Plumping Face Cream', 'Cream with volufiline.');
const PERFUME = { title: 'Rose Eau de Parfum', product_type: 'Perfume', description: 'Parfum.' };
const NEEDS = ['sensitive skin', 'dry skin', 'acne prone skin', 'rosacea', 'redness', 'a damaged barrier', 'peeling skin', 'stinging skin'];

test('a skin need hides no retinoid, acid, anti-aging, fragranced or plumping product', () => {
  const queries = [
    ...NEEDS.map((need) => `cream for ${need}`),
    'cream', 'night cream', 'moisturizer', 'gentle cream', 'brightening cream', 'barrier repair moisturizer', 'ceramide cream',
    'travel moisturizer', '敏感肌面霜', '温和面霜', '屏障修护面霜',
  ];
  for (const query of queries) {
    for (const product of [RETINOL, ACID, ANTI_AGING, PERFUMED, SCENTED, PLUMPING]) {
      // a plumping active is no brightening one: that is about the type of product, not the skin
      if (product === PLUMPING && query === 'brightening cream') continue;
      assert.equal(hidden(query, product), false, `${query}: ${product.title}`);
    }
  }
});

test('a search that names retinol shows it, in every product form and for every skin need', () => {
  for (const [form, type] of [['cream', 'Moisturizer'], ['night cream', 'Moisturizer'], ['moisturizer', 'Moisturizer'], ['eye cream', 'Eye Cream'], ['cleanser', 'Cleanser'], ['sunscreen', 'Sunscreen'], ['serum', 'Serum'], ['toner', 'Toner']]) {
    const product = { title: `Retinol ${form}`, product_type: type, description: `A ${form} with retinol.` };
    for (const query of [`retinol ${form}`, `gentle retinol ${form}`, `brightening retinol ${form}`, `fragrance free retinol ${form}`, ...NEEDS.map((need) => `retinol ${form} for ${need}`)]) {
      assert.equal(hidden(query, product), false, query);
    }
  }
});

test('what the buyer asks to leave out stays out, also beside a skin need', () => {
  for (const query of ['retinol free cream', 'no retinol cream', 'retinol free cream for sensitive skin', '不要视黄醇的面霜']) assert.equal(hidden(query, RETINOL), true, query);
  for (const query of ['fragrance free cream', 'fragrance-free cream for dry skin', '无香精面霜']) {
    assert.equal(hidden(query, PERFUMED), true, query);
    assert.equal(hidden(query, SCENTED), true, query);
    for (const product of [RETINOL, ACID, ANTI_AGING]) assert.equal(hidden(query, product), false, `${query}: ${product.title}`);
  }
  for (const query of ['unscented face cream', 'face cream without fragrance', 'face cream with no fragrance']) assert.equal(hidden(query, SCENTED), true, query);
});

test('a perfume is no answer to a skin need, unless the search asks for one', () => {
  for (const query of ['redness', 'dry skin', 'sensitive skin', 'face cream', 'cream for acne prone skin']) assert.equal(hidden(query, PERFUME), true, query);
  for (const query of ['perfume', 'perfume for sensitive skin', 'gentle perfume', 'travel size perfume']) assert.equal(hidden(query, PERFUME), false, query);
});

test('an active serum or toner is still no moisturizer; an acid cream is one', () => {
  assert.equal(hidden('ceramide moisturizer', { title: 'Azelaic Acid Suspension 10%', product_type: 'Treatment' }), true);
  assert.equal(hidden('ceramide moisturizer', { title: 'Glycolic Acid Toner', product_type: 'Toner' }), true);
  assert.equal(hidden('ceramide moisturizer', { title: 'Glycolic Acid Cream', product_type: 'Moisturizer' }), false);
  assert.equal(hidden('ceramide moisturizer', { title: 'Glycolic Peel Cream', product_type: 'Moisturizer' }), false);
});

test('strong serums are listed after the gentler ones, never dropped', () => {
  const serum = (title) => ({ product_id: title, title, product_type: 'Serum', category: 'serum', description: title });
  const strong = ['Vitamin C 20% Serum', 'Niacinamide 10% + Zinc 1% Serum'].map(serum);
  const gentle = ['Azelaic Serum', 'Tranexamic Serum', 'Oat Serum', 'Licorice Serum'].map(serum);
  const order = (list) => polishBeautyProductRankingForDisplay(list, 'brightening serum for sensitive skin', 12).map((product) => product.title);
  assert.deepEqual(order([strong[0], ...gentle, strong[1]]), [...gentle, ...strong].map((product) => product.title));
  // too few gentle ones to fill the top: the order stays as it was
  const few = [strong[0], gentle[0], gentle[1], strong[1], gentle[2]];
  assert.deepEqual(order(few), few.map((product) => product.title));
});

test('the search contract: only a plain no is a no-retinoid constraint; "pregnant" is no beauty search of its own', () => {
  const contract = (rawQuery) => buildSearchQualityContract({ rawQuery });
  for (const query of ['retinol free cream', 'retinoid-free serum', '不要视黄醇的面霜', '不含视黄醇 面霜', '避开视黄醇 面霜']) {
    assert.equal(contract(query).hard_constraints.exclusions.includes('retinoid_forward'), true, query);
  }
  for (const query of ['retinol cream', 'pregnancy safe cream', '孕期 面霜', 'retinol cream while pregnant']) {
    assert.equal(contract(query).hard_constraints.exclusions.includes('retinoid_forward'), false, query);
    assert.equal(contract(query).target_domain, 'beauty', query);
  }
  for (const query of ['pregnant', 'trying to conceive', '孕期']) assert.equal(contract(query).target_domain, 'other', query);
});
