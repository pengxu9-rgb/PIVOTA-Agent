'use strict';

// LEFT OUT LAST (src/services/searchLeftOut.js, SEARCH_LEFT_OUT_LAST, default off). The rule itself; the whole search is in
// tests/integration/search_left_out_last_postgres.test.js. Every brand and product name is a placeholder.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FLAG, isNamedForLeftOut, leftOutLast, readLeftOut } = require('../src/services/searchLeftOut');
const words = require('../src/services/negationWords');
const retinoid = require('../src/services/retinoidSafetySignal');

const hard = { brand: { brand_key: 'quillora', canonical: 'quillora beauty', alias: 'quillora' } };
const contract = { target_domain: 'beauty', hard_constraints: hard };
const read = (query, extra = {}) => readLeftOut(query, { ...hard, ...extra }).words;
const titles = (list) => list.map((product) => product.title);
const list = (...names) => names.map((title) => ({ title }));
const order = (queryText, products, extra = {}) => titles(leftOutLast(products, { queryText, contract: { ...contract, hard_constraints: { ...hard, ...extra } } }));
test.beforeEach(() => { process.env[FLAG] = '1'; });
test.after(() => { delete process.env[FLAG]; delete process.env.SEARCH_NAME_WORDS_FIRST; });

test('what a search leaves out, however it is said', () => {
  for (const [query, expected] of [
    ['quillora without charcoal', ['charcoal']],
    ['quillora w/o charcoal', ['charcoal']],
    ['quillora charcoal-free', ['charcoal']],
    ['quillora charcoal free mask', ['charcoal']],
    ['quillora anything but red', ['red']],
    ['quillora 0% alcohol', ['alcohol']],
    ['quillora 0 alcohol', ['alcohol']],
    ['quillora exclude glitter', ['glitter']],
    ['quillora glitter excluded', ['glitter']],
    ['quillora shimmer-less', ['shimmer']],
    ["quillora I don't want glitter", ['glitter']],
    ['quillora can’t use any coconut oil', ['coconut oil']],
    ['quillora i am allergic to nuts', ['nut']],
    ['quillora charcoal broke me out', ['charcoal']],
    ['quillora that isn’t matte', ['matte']],
    ['quillora not too heavy', ['heavy']],
    ['quillora without a box', ['box']],
    ['quillora no transfer', ['transfer']],
    ['quillora ohne Parfüm', ['parfum']],
    ['quillora no vitamin C', ['vitamin c']],
    ['quillora salicylic acid free', ['salicylic']],
    ['quillora sulfate & paraben-free', ['paraben']],
    ['not matte, not sticky, not greasy quillora', ['matte', 'sticky', 'greasy']],
    ['lipstick without glitter', ['glitter']],
    // What stood on both sides of it is not read as one text.
    ['quillora rose without charcoal free shipping', ['charcoal']],
  ]) assert.deepEqual(read(query), expected, query);
});

test('a list with "or" or "nor" leaves out each of its words, up to three', () => {
  for (const [query, expected] of [
    ['quillora toner with no alcohol or fragrance', ['alcohol', 'fragrance']],
    ['quillora without charcoal or the red', ['charcoal', 'red']],
    ['quillora no red nor pink', ['red', 'pink']],
    ['quillora neither matte nor sticky', ['matte', 'sticky']],
    ['quillora no red or pink or orange or mauve', ['red', 'pink', 'orange']],
    ['quillora no charcoal or no glitter', ['charcoal', 'glitter']],
    // What follows is wanted, or may be.
    ['quillora no charcoal and glitter', ['charcoal']],
    ['quillora no charcoal, red or pink', ['charcoal']],
    ['quillora no charcoal orange', ['charcoal']],
    ['quillora no charcoal or for dry skin', ['charcoal']],
    ['quillora charcoal free or vegan', ['charcoal']],
    ['quillora red or pink', []],
  ]) assert.deepEqual(read(query), expected, query);
  assert.deepEqual(order('quillora no charcoal or glitter', list('Charcoal Mask', 'Rose Mist', 'Glitter Veil', 'Day Cream')), ['Rose Mist', 'Day Cream', 'Charcoal Mask', 'Glitter Veil']);
});

test('not everything after a "no" is left out', () => {
  for (const query of ['quillora no more than 20 dollars', 'quillora not over 30', 'quillora under 20 not 30', 'quillora no 5', 'quillora free shipping',
    'quillora glitter free shipping', 'quillora free gift', 'quillora glitter with free gift', 'quillora no shipping cost', 'quillora not expensive', 'quillora glitter less than 20', 'quillora no makeup look', 'quillora no more frizz', 'quillora no more tears', 'quillora no more dark circles', 'quillora why not red', 'quillora hair with no volume',
    'quillora avoid breakouts', 'quillora stop colour fading', 'quillora never too late', 'quillora razor burn', 'quillora nut allergy',
    'not your quills', 'without our quills', 'not their quills', 'not her quills', 'not his quills', 'quillora sensitive to cold', 'quillora pump replacement', 'quillora skip-care', 'quillora when i get no sleep', 'quillora glitter', 'quillora', '', null,
    // The brand is not left out, and nothing is read across it.
    'quillora not quillora', 'not quillora glitter', 'glitter quillora free']) assert.deepEqual(read(query), [], String(query));
  const people = { brand: { brand_key: 'free fern', canonical: 'free fern', alias: 'free fern' } };
  assert.deepEqual(readLeftOut('glitter free fern', people).words, []);
  assert.deepEqual(readLeftOut('free fern without glitter', people).words, ['glitter']);
});

test('the kind the page is made of is not left out of it, another kind is', () => {
  assert.deepEqual(read('quillora not lipstick', { category_path_prefix: 'beauty/makeup/lip/' }), []);
  assert.deepEqual(read('quillora lipstick not matte lipstick', { category_path_prefix: 'beauty/makeup/lip/' }), ['matte']);
  assert.deepEqual(read('quillora cream without perfume', { category_path_prefix: 'beauty/skincare/moisturize/' }), ['perfume']);
  // Not a kind: many items of that category do not carry the word.
  assert.deepEqual(read('quillora without salicylic acid', { category_path_prefix: 'beauty/skincare/treat/' }), ['salicylic']);
});

test('items named for it go last, both groups keep their order, and none is lost', () => {
  const page = list('Charcoal Mask', 'Rose Mist', 'Charcoals Duo', 'Day Cream', 'Zephyr Veil');
  assert.deepEqual(order('quillora without charcoal', page), ['Rose Mist', 'Day Cream', 'Zephyr Veil', 'Charcoal Mask', 'Charcoals Duo']);
  assert.deepEqual(order('quillora no vitamin c', list('Vitamin-C Serum', 'Vitamin E Oil', 'Mist')), ['Vitamin E Oil', 'Mist', 'Vitamin-C Serum']);
  assert.deepEqual(titles(leftOutLast([{ name: 'Charcoal Mask' }, { title: 'Veil', product_type: 'Charcoal' }, { title: 'Mist' }], { queryText: 'no charcoal', contract })),
    ['Mist', undefined, 'Veil']);
  for (const query of ['quillora', 'quillora without lanolin', 'quillora free shipping']) {
    assert.equal(leftOutLast(page, { queryText: query, contract }), page, query);
  }
  const all = list('Charcoal Mask', 'Charcoal Soap');
  assert.equal(leftOutLast(all, { queryText: 'quillora without charcoal', contract }), all);
});

test('an item whose name says it has none, or carries every word typed, is not moved', () => {
  for (const [query, names] of [
    ['quillora no sebum', ['No-Sebum Veil', 'Sebum Control Powder', 'Anti Sebum Mist']],
    ['quillora fragrance free', ['Fragrance-Free Milk', 'Zero Fragrance Milk']],
    ['quillora no transfer lipstick', ['Transfer-Proof Lipstick', 'Transfer Resistant Tint']],
    ['quillora zero pore pad', ['Zero Pore Pads']],
    ['quillora zero pores', ['Zero Pore Pads']],
    ['the cant stand powder by quillora', ["Can't Stand Powder"]],
    ['quillora cant stand powders', ["Can't Stand Powder"]],
    ['quillora without sebum', ['No-Sebum Veil, Sebum Free']],
    ['quillora cant stand powder', ["Can't Stand Powder"]],
    ['quillora soon jung free', ['Soonjung 10 Free Balm']],
  ]) assert.deepEqual(order(query, list(...names, 'Mist')), [...names, 'Mist'], query);
  assert.deepEqual(order('quillora no sebum', list('Sebum Veil', 'No Sebum Veil')), ['No Sebum Veil', 'Sebum Veil']);
  // It says so of one thing, and is named for another.
  assert.equal(isNamedForLeftOut({ title: 'Rose Milk, Rose Free Shipping' }, readLeftOut('quillora no rose', hard)), true);
});

test('the switch: off by default, exactly 1, read per call, and not in need of the name words switch', () => {
  const page = list('Charcoal Mask', 'Mist'); const search = { queryText: 'quillora without charcoal', contract };
  for (const value of [undefined, '', '0', 'true', 'on']) {
    if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
    assert.equal(leftOutLast(page, search), page, String(value));
  }
  process.env[FLAG] = '1';
  for (const name of [undefined, '1']) {
    if (name) process.env.SEARCH_NAME_WORDS_FIRST = name; else delete process.env.SEARCH_NAME_WORDS_FIRST;
    assert.deepEqual(order('quillora without charcoal', page), ['Mist', 'Charcoal Mask']);
    assert.deepEqual(order('quillora zero pore', list('Zero Pore Pads', 'Pore Mist', 'Mist')), ['Zero Pore Pads', 'Mist', 'Pore Mist']);
  }
  delete process.env.SEARCH_NAME_WORDS_FIRST;
  // An exact name has its own rule, and without a contract there is nothing to go by.
  assert.deepEqual(order('quillora without charcoal', page, { exact_product_anchor: 'without charcoal' }), titles(page));
  assert.equal(leftOutLast(page, { queryText: 'quillora without charcoal', contract: null }), page);
});

test('one list of wordings: the retinoid reader reads the shared one, and not the ways that are for any word', () => {
  for (const name of ['NEGATION_BEFORE_NAME_LATIN', 'NEGATION_AFTER_NAME_LATIN']) assert.equal(retinoid[name], words[name], name);
  for (const text of ['no retinol', 'retinol free', 'avoid any retinol', 'retinol broke me out', 'stop using retinol']) {
    assert.deepEqual(retinoid.retinoidSafetyClassesForText(text), [retinoid.RETINOID_REFUSED], text);
  }
  for (const text of ['omit retinol', 'retinol excluded', 'retinol isnt cheap', 'retinol for less']) assert.deepEqual(retinoid.retinoidSafetyClassesForText(text), [], text);
});

test('what a buyer leaves out is not written anywhere', () => {
  const written = []; const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const stdout = process.stdout.write;
  for (const name of Object.keys(real)) console[name] = (...args) => written.push(args);
  process.stdout.write = (chunk, ...rest) => { written.push(String(chunk)); return typeof rest.at(-1) === 'function' ? rest.at(-1)() : true; };
  let result;
  try { result = leftOutLast(list('Walnut Scrub', 'Mist'), { queryText: 'quillora allergic to walnut', contract }); } finally { Object.assign(console, real); process.stdout.write = stdout; }
  assert.deepEqual(written, []);
  // The items are the ones that came in: nothing is added to them.
  assert.deepEqual(result, [{ title: 'Mist' }, { title: 'Walnut Scrub' }]);
});

test('a long text or a full list costs little', () => {
  // Only the start of a text is read.
  assert.deepEqual(read(`quillora ${'mist '.repeat(20)} without charcoal`), ['charcoal']);
  assert.deepEqual(read(`quillora ${'mist '.repeat(80)} without charcoal`), []);
  const page = Array.from({ length: 200 }, (_, i) => ({ title: `Velvet ${i % 3 ? 'Meadow' : 'Charcoal'} Veil Number ${i} for Every Day`, product_type: 'Cream' }));
  const time = (queryText) => { const start = process.cpuUsage(); for (let i = 0; i < 20; i += 1) leftOutLast(page, { queryText, contract }); return process.cpuUsage(start).user / 20000; };
  time('quillora without charcoal');
  assert.ok(time('quillora without charcoal, not matte, no glitter') < 50);
  assert.ok(time(`quillora ${'not too no free without '.repeat(2000)}`) < 50);
});
