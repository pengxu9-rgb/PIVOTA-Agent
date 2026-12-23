'use strict';

// NAME WORDS FIRST (src/services/searchNameWordsFirst.js, SEARCH_NAME_WORDS_FIRST, default off). The rule itself; the whole
// search is in tests/integration/search_name_words_first_postgres.test.js. Every brand and product name is a placeholder.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FLAG, carriedWords, carriesEveryNameWord, nameWordsFirst, typedNameWords } = require('../src/services/searchNameWordsFirst');

const { buildCanonicalSearchQualitySql } = require('../src/services/canonicalSearchQualitySql');

const hard = { brand: { brand_key: 'quillora', canonical: 'quillora beauty', alias: 'quillora' } };
const contract = { target_domain: 'beauty', hard_constraints: hard };
const PAGE = ['Artist Blush', 'Meadow Highlighter', 'Lid Lacquer', 'Velvet Lid Primer', 'Zephyr Mist'].map((title) => ({ title }));
const titles = (list) => list.map((product) => product.title);
const order = (queryText, products = PAGE, extra = {}) => titles(nameWordsFirst(products, { queryText, contract: { ...contract, ...extra } }));
test.beforeEach(() => { process.env[FLAG] = '1'; });
test.after(() => { delete process.env[FLAG]; });

test('the name words are what is left without the brand, the kind, filler words and numbers', () => {
  for (const [query, words] of [
    ['Quillora lid lacquer', ['lid', 'lacquer']],
    ['lid lacquer by Quillora Beauty', ['lid', 'lacquer']],
    ['quillora meadow cloud blush', ['meadow', 'cloud']],
    ['quillora lipstick', []],
    ['quillora', []],
    ['best quillora products under 30', []],
    ['quillora lacquer 250', ['lacquer']],
    ['quillora 0% retinol', ['0', 'retinol']],
    ['quillora 0 retinol', ['0', 'retinol']],
    ['quillora everyday makeup', ['everyday']],
    ['cheap quillora skincare', []],
    ['quillora lash brushes', ['lash', 'brush']],
    ['quillora Lid LIDS', ['lid']],
    ['quillora crème brûlée', ['creme', 'brulee']],
    ['where to buy quillora lacquer, shipping price', ['lacquer']],
    ['quillora new arrivals sale', []],
    // What says "leave this out" or "for this skin" is a word like any other: an item must carry it too.
    ['quillora without retinol', ['without', 'retinol']],
    ['quillora no retinol', ['no', 'retinol']],
    ['quillora soap w/o scent', ['soap', 'without', 'scent']],
    ['quillora hand cream -jasmine', ['hand', 'cream', 'without', 'jasmine']],
    ['quillora for dry skin', ['dry', 'skin']],
    ['quillora No. 5', []],
    // The kind too, when it is what is left out.
    ['quillora fragrance-free serum', ['fragrance', 'free', 'serum']],
    ['quillora no perfume', ['no', 'perfume']],
  ]) assert.deepEqual(typedNameWords(query, hard), words, query);
  // Typed joined, or in part, the brand is still no name word.
  assert.deepEqual(typedNameWords('mossandlane lacquer', { brand: { brand_key: 'm', canonical: 'moss and lane', alias: 'moss and lane' } }), ['lacquer']);
});

test('a name carries a word in the plural, joined or split, and never as a part of another word', () => {
  for (const [title, typed, count] of [
    ['Lid Lacquers', ['lid', 'lacquer'], 2],
    ['Softmoss Cream', ['soft', 'moss'], 2],
    ['Soft Moss Cream', ['softmoss'], 1],
    ['Eyelid Balm', ['lid'], 0],
    ['Glass Skin', ['glass'], 1],
  ]) assert.equal(carriedWords({ title }, typed), count, title);
  assert.equal(carriedWords({ name: 'Cloud', product_type: 'Lacquer' }, ['lacquer', 'cloud']), 2);
  assert.equal(carriedWords({}, ['lid']), 0);
});

test('items that carry every word go first, all others keep their order, and none is lost', () => {
  assert.deepEqual(order('quillora lid lacquer'), ['Lid Lacquer', 'Artist Blush', 'Meadow Highlighter', 'Velvet Lid Primer', 'Zephyr Mist']);
  assert.deepEqual(order('quillora lid'), ['Lid Lacquer', 'Velvet Lid Primer', 'Artist Blush', 'Meadow Highlighter', 'Zephyr Mist']);
  assert.equal(order('quillora lid balm', PAGE).join(), titles(PAGE).join());
});

test('what a search leaves out, or a dry shampoo for dry skin, is never put first, however it is said', () => {
  const list = ['Rose Water', 'Day Cream', 'Retinol Serum', 'Matte Tint', 'Alcohol Wipes', 'Dry Shampoo', 'Oily Scalp Tonic', 'Sebum Veil'].map((title) => ({ title }));
  for (const query of ['quillora without retinol', 'quillora no retinol', 'quillora retinol free', 'quillora retinol-free', 'quillora avoid retinol',
    'quillora retinol scares me', 'quillora serum w/o retinol', 'quillora -retinol', 'quillora instead of retinol', 'quillora not matte', "quillora that isn't matte",
    'quillora nothing matte', 'quillora skip the alcohol', 'quillora i hate alcohol', 'quillora alcohol free', 'quillora anything but matte', 'quillora no sebum',
    'quillora for dry skin', 'quillora for oily skin', 'quillora dry face', 'quillora where to buy sale']) assert.deepEqual(order(query, list), titles(list), query);
  for (const [query, title] of [['quillora alcohol free', 'Alcohol-Free Mist'], ['quillora no sebum', 'No-Sebum Veil'], ['quillora for dry skin', 'Balm for Dry Skin'],
    ['quillora fragrance-free', 'Fragrance-Free Milk']]) assert.equal(order(query, [...list, { title }])[0], title, query);
});

test('a search is read once, not once for every product, and another search is read anew', () => {
  let reads = 0;
  const counted = { target_domain: 'beauty', hard_constraints: {
    brand: { brand_key: 'quillora', canonical: 'quillora', get alias() { reads += 1; return 'quillora'; } } } };
  const named = (title, queryText) => carriesEveryNameWord({ title }, { queryText, contract: counted });
  assert.equal(named('Lid Lacquer', 'quillora lid lacquer'), true);
  const once = reads;
  for (let i = 0; i < 50; i += 1) named('Lid Lacquer', 'quillora lid lacquer');
  assert.equal(reads, once);
  assert.equal(named('Lid Lacquer', 'quillora zephyr'), false);
  assert.equal(named('Lid Lacquer', 'quillora lid lacquer'), true);
});

test('an item is the one named only when it carries every word, and a voucher or a free gift is not an item', () => {
  const named = (title, queryText) => carriesEveryNameWord({ title }, { queryText, contract });
  assert.equal(named('Weighty Lid Lacquer', 'quillora lid lacquer'), true);
  assert.equal(named('Velvet Lid Primer', 'quillora lid lacquer'), false);
  assert.equal(named('Lid Lacquer', 'quillora'), false);
  for (const title of ['Winter Gift Box', 'Moss Cream Set with FREE GIFT']) assert.equal(named(title, 'quillora gift set'), true, title);
  for (const title of ['Gift Voucher', 'FREE GIFT worth 25']) assert.equal(named(title, 'quillora gift set'), false, title);
});

test('the statement: an item with no category of its own needs every word typed, and only with the switch', () => {
  const names = require('../src/services/canonicalSearchQualitySql');
  const build = (effective_query = 'quillora lid lacquer') => {
    const params = [];
    const { where } = buildCanonicalSearchQualitySql({ contract: { ...contract, query_class: 'brand_browse', effective_query },
      params, categoryPredicate: 'TRUE', defaultWhere: 'TRUE', defaultBrandWhere: '' });
    return where.split(' AND $')[0].split(names.identitySql(names.OWN_NAME_INPUTS_SQL)).join('NAME')
      .replace(/\$(\d+)/g, (_, n) => { const value = String(params[n - 1]); return value.length > 60 ? 'KIND' : `'${value}'`; })
      .replace(/^\(.*? LIKE 'beauty\/%' OR \(.*? IN \('', 'beauty'\)/, "((CATEGORY LIKE 'beauty/%' OR (CATEGORY IN ('', 'beauty')");
  };
  const word = (text) => `NAME ~ '(^| )${text}(e?s)?($| )'`;
  assert.equal(build(), `((CATEGORY LIKE 'beauty/%' OR (CATEGORY IN ('', 'beauty') AND (NAME ~ KIND OR (${word('lid')} AND ${word('lacquer')})))))`);
  const kindOnly = "((CATEGORY LIKE 'beauty/%' OR (CATEGORY IN ('', 'beauty') AND NAME ~ KIND)))";
  assert.equal(build('quillora'), kindOnly);
  assert.ok(build('quillora without retinol').includes(`(${word('without')} AND ${word('retinol')})`));
  delete process.env[FLAG];
  assert.equal(build(), kindOnly);
});

test('an item filed outside beauty is not the one named, wherever it was found', () => {
  const { scoreBeautyExternalSeedProduct, inferBeautyMainlineIntent } = require('../src/server')._debug;
  const queryText = 'quillora lid lacquer';
  const score = (category_path) => scoreBeautyExternalSeedProduct({ product: { product_id: 'x', title: 'Weighty Lid Lacquer', brand: 'Quillora', category_path },
    queryText, intent: inferBeautyMainlineIntent(queryText), normalizedQuery: queryText, queryTokens: queryText.split(' '), searchQualityContract: contract });
  for (const path of [[], ['beauty']]) assert.notEqual(score(path).score, -30, String(path));
  assert.equal(score(['home', 'kitchen']).score, -30);
  delete process.env[FLAG];
  assert.equal(score([]).score, -30);
});

test('nothing changes when no name is typed, no brand is asked for, the name has its own rule, or the switch is off', () => {
  const same = (queryText, extra) => assert.equal(nameWordsFirst(PAGE, { queryText, contract: extra === null ? null : { ...contract, ...extra } }), PAGE, queryText);
  same('quillora blush');
  same('lid lacquer', { hard_constraints: {} });
  same('quillora lid lacquer', { hard_constraints: { ...hard, exact_product_anchor: 'lid lacquer' } });
  same('quillora lid lacquer', { target_domain: 'fashion' });
  same('quillora lid lacquer', null);
  for (const off of ['', '0', 'on', 'true']) { process.env[FLAG] = off; same('quillora lid lacquer'); }
  delete process.env[FLAG]; same('quillora lid lacquer');
});
