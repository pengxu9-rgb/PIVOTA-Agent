'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const original = process.env;
process.env = { ...original, SEARCH_BUDGET_REQUIRE_MARKER: '1' };
after(() => { process.env = original; });

let door, rank, proof;
before(async () => {
  rank = await import('../mcp-server/src/hostedCrossSourceRank.js');
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
});

const time = '2026-12-27T00:00:00.000Z';
const item = (title, extra) => ({ title, currency: 'USD', price: 19, in_stock: true, ...extra });

// The supplier and store can agree on a real ID, price and stock even when
// the underlying option is the base model and the parent names an upgrade.
function observe(query, name, label, primary = []) {
  const variant = { id: 'gid://shopify/ProductVariant/100001', title: label,
    seller: { domain: 'shop.example' }, url: 'https://shop.example/products/part?variant=100001',
    price: { amount: 1900, currency: 'USD' }, availability: { available: true }, options: [{ name, label }] };
  const product = { id: 'gid://shopify/Product/100101', title: query, variant_count: 1, variants: [variant],
    options: [{ name, values: [label] }] };
  if (name == null) {
    delete variant.options;
    delete product.options;
  }
  proof.observeProduct(product, product, { source: door.SERVE_SOURCE, market: 'US', currency: 'USD' });
  const args = { market: 'US', currency: 'USD', query, observedAt: time };
  const [row] = door.catalogItemsOf([product], { ...args, compare: true });
  assert.equal(JSON.stringify(row), JSON.stringify(door.catalogItemsOf([product], args)[0]));
  const [option] = row.catalog_variants;
  option.store_check = { amount_minor: 1900, currency: 'USD', checked_at: time, in_stock: true };
  return [rank.crossSourceNote(query, primary, [row]), rank.transactionPriority(row),
    rank.transactionNote(query, [], [row], new WeakSet([option]))];
}

test('an ambiguous primary cannot leave an incompatible Shopify option as the only suggestion', () => {
  for (const [query, full, axis, label] of [
    ['아이폰 15 프로 케이스', '아이폰 15 프로', '모델명', '아이폰 15'],
    ['아이폰 15 프로 케이스', '아이폰 15 프로', '기종 선택', '15'],
    ['아이폰 15 프로 케이스', '아이폰 15 프로', 'Title', '15'],
    ['Phone 15 Pro case', 'Phone 15 Pro', 'Phone Model', 'Phone 15'],
    ['Phone 15 Pro case', 'Phone 15 Pro', 'Model', 'Pro'],
    ['Phone 15 Pro case', 'Phone 15 Pro', 'Model', 'Default Title'],
  ]) {
    assert.deepEqual(observe(query, axis, label, [item(query, { model: full })]), ['', 0, ''], axis);
  }
});

test('missing or arbitrary axis names cannot turn numeric prefixes into exact matches', () => {
  for (const [query, full, short] of [
    ['아이폰 15 프로 케이스', '아이폰 15 프로', '아이폰 15'],
    ['아이폰 15 프로 케이스', '아이폰 15 프로', '15'],
    ['Phone 15 Pro case', 'Phone 15 Pro', 'Phone 15'],
    ['렌즈 캡 X-610 플러스 케이스', 'X610 플러스', 'X610'],
  ]) {
    for (const axis of [null, 'Title', 'Device', '호환 기기', 'phone_model', 'Size']) {
      assert.deepEqual(observe(query, axis, short, [item(query, { model: full })]), ['', 0, ''], String(axis));
    }
    for (const fields of [{ variant_title: short }, { variants: [{ title: short }] },
      { offers: [{ name: short }] }, { visible_option_labels: [short] }]) {
      assert.equal(rank.crossSourceNote(query, [item(query, fields)], []), '', query);
    }
  }
});

test('a complete ending in primary still wins over an untyped shortened variant', () => {
  const query = '렌즈 캡 X-610 플러스';
  const [note, priority, transaction] = observe(query, null, 'X610', [item(query, { model: 'X610 플러스' })]);
  assert.match(note, /Inspect products row 1 first/);
  assert.equal(priority, 0);
  assert.equal(transaction, '');
});

test('a model prefix cannot earn an exact lead or purchase hint from the parent name', () => {
  for (const [query, axis, model] of [
    ['아이폰 15 프로용 핑크색 실리콘 케이스', 'Model', '15'],
    ['아이폰 15 프로용 핑크색 실리콘 케이스', '호환 기종', '15'],
    ['아이폰 15 프로용 핑크색 실리콘 케이스', '모델명', '15'],
    ['pink silicone case for Phone 15 Pro', 'Phone Model', 'Phone 15'],
    ['pink silicone case for Phone 15 Pro', 'Model', 'Phone'],
    ['pink silicone case for Phone 15 Pro', 'Model', 'Default Title'],
    ['pink silicone case for Phone 15 Pro', 'model', 'Phone 15'],
    ['렌즈 캡 X-610 플러스', '모델', 'X610'],
    ['cover for Vega Z28 Pro Max', 'Ｍｏｄｅｌ', 'Z28 Pro'],
    ['cover for Vega 15 Plus 15', 'Model', '15'],
  ]) {
    assert.deepEqual(observe(query, axis, model), ['', 0, ''], query);
    for (const fields of [{ model }, { variants: [{ model }] }, { offers: [{ model }] }]) {
      assert.equal(rank.crossSourceNote(query, [item(query, fields)], []), '', query);
    }
  }
});

test('a model axis retains its meaning in supplier field names and display labels', () => {
  const query = 'case for Phone 15 Pro';
  for (const axis of ['Phone Model', 'phone_model', 'phoneModel', 'MODEL_NAME', 'model_number',
    'modelName', 'SKUModel', 'deviceMODEL', 'Phone-Model', 'ｐｈｏｎｅ＿ｍｏｄｅｌ', '모델']) {
    assert.deepEqual(observe(query, axis, 'Pro'), ['', 0, ''], axis);
    const [lead, priority, transaction] = observe(query, axis, 'Phone 15 Pro');
    assert.match(lead, /row 1 first/, axis);
    assert.equal(priority, 2, axis);
    assert.match(transaction, /exact search name/, axis);
  }
});

test('complete model endings and other option types retain their ordinary rank', () => {
  for (const [query, axis, label] of [
    ['케이스 아이폰 15 프로', null, '아이폰 15 프로'],
    ['case for Phone 15 Pro', 'Device', 'Phone 15 Pro'],
    ['렌즈 캡 X-610', '모델', 'X610'], ['cover for Vega Z28 Pro Max', 'Model', 'Z28 Pro Max'],
    ['case for Phone 15', 'Model', '15'], ['2 m HDMI cable', 'Length', '2m'],
    ['케이블 2m 세트', '길이', '2m'], ['3 pack pencils', 'Quantity', '3'], ['2024 annual planner', 'Year', '2024'],
  ]) {
    const [note, priority, transaction] = observe(query, axis, label);
    assert.match(note, /row 1 first/, query);
    assert.equal(priority, 2, query);
    assert.match(transaction, /exact search name/, query);
    if (axis === 'Model' || axis === '모델') {
      assert.match(rank.crossSourceNote(query, [item(query, { model: label })], []), /row 1 first/, query);
    }
  }
});
