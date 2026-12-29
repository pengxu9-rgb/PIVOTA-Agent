'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { conflictingVariantFacts, conflictingRequestFacts } = require('../src/services/catalogOfferIdentity');
const selected = { selected_variant_id: '407', stock_variant_id: 407, price_variant_id: '407',
  option_variant_id: 'gid://shopify/ProductVariant/407', price: 199, in_stock: true };
test('canonical identifiers and selected SKU price survive a cheaper sibling', () => {
  assert.equal(conflictingVariantFacts({ ...selected, min_price: 5, variants: [
    { id: '406', price: 5 }, { id: '407', price: 199 },
  ] }), false);
});
for (const [label, fields] of Object.entries({
  price: { priceVariantId: '406' }, availability: { stockVariantId: '406' }, option: { optionVariantId: '406' },
  unbound: { selected_variant_id: undefined }, incomplete: { stock_variant_id: null },
  ambiguous: { variants: [{ id: '407' }, { id: '407' }] },
  borrowed: { variants: [{ id: '406', price: 199 }, { id: '407', price: 200 }] },
  pointer: { source_url: 'https://shop.example/products/set?variant=408' },
  minimum: { price_source: 'min_price', price: 5 }, nested: { inventory: { variantId: 406 } },
  money: { pricing: { current: { variant_id: 408 } } },
  provenance: { product_payload: { option: { variant_id: 409 } } },
})) test('withhold conflicting or unbound variant facts – ' + label, () => {
  assert.equal(conflictingVariantFacts({ ...selected, ...fields }), true);
});
test('partial provenance is insufficient on a flattened offer', () => {
  const { stock_variant_id, ...partial } = selected;
  assert.equal(conflictingVariantFacts(partial), true);
});
for (const [query, ok, wrong] of [
  ['Nordstar N74 suitcase', { brand: 'Nordstar' }, { brand: 'Starfall' }],
  ['旅行箱 20英吋', { size: '20in' }, { size: '28in' }],
  ['登机箱 20英寸', { size: '20in' }, { size: '28in' }],
  ['スーツケース 20インチ', { size: '20in' }, { size: '28in' }],
  ['기내용 캐리어 20인치', { size: '20in' }, { size: '28in' }],
  ['여행용 돼지코 2개입', { pack_count: 2 }, { packCount: 3 }],
  ['여행용 돼지코 2팩', { packCount: 2 }, { pack_size: 3 }],
  ['充電器 Aタイプ', { plug_type: 'Type A' }, { plugType: 'Type C' }],
  ['Type A travel adapter', { plug_type: 'A' }, { plug_type: 'C' }],
]) test('check requested attributes – ' + query, () => {
  assert.equal(conflictingRequestFacts(query, { title: query, ...ok }), false);
  assert.equal(conflictingRequestFacts(query, { title: query, ...wrong }), true);
});
