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

const page = 'https://store.example/products/case';
for (const key of ['pivota_canonical_url', 'pivotaCanonicalUrl', 'pivotaCanonicalURL', 'canonicalUrl',
  'sourceUrl', 'productUrl', 'destination_url', 'destinationUrl', 'merchant_canonical_url',
  'merchantCanonicalUrl', 'external_redirect_url', 'variant_url', 'storefront_url',
  'onlineStoreUrl', 'online_store_url', 'onlineStoreURL', 'checkout_url', 'checkoutUrl', 'checkoutURL',
  'external_url', 'externalUrl', 'externalCanonicalUrl', 'external_destination_url', 'redirect_url',
  'continue_url', 'cartUrl', 'pivota_url', 'listing_url']) {
  test('require matching seller variant on ' + key, () => {
    const row = { ...selected, canonical_url: null, [key]: page + '?variant=407&tracking=1' };
    assert.equal(conflictingVariantFacts(row), false);
    row[key] = page + '?variant=777';
    assert.equal(conflictingVariantFacts(row), true);
    assert.equal(conflictingVariantFacts({ ...row, canonical_url: page + '?variant=407' }), true);
  });
}

test('fallback URL selectors agree across query encoding, nested payloads and raw Shopify IDs', () => {
  const gid = 'gid://shopify/ProductVariant/407?shcgid=a';
  const raw = url => ({ url: page + '?variant=407', product_payload: { seed_data: {
    snapshot: { pivota_canonical_url: url },
  } } });
  assert.equal(conflictingVariantFacts(raw('/products/case?%76ariant=407#part'), gid), false);
  assert.equal(conflictingVariantFacts(raw(page + '#part?variant=777'), gid), false);
  for (const query of ['%76ariant=777', 'Variant=777', 'variant=407&variant=777', 'variant=407&Variant=407',
    'variant=', 'variant_id=777', 'variantId=777', 'variant=407&selling_plan=1']) {
    assert.equal(conflictingVariantFacts(raw(page + '?' + query), gid), true, query);
  }
});

test('a selected seller option must agree with the links on every selected projection', () => {
  const url = page + '?variant=407';
  const wrong = page + '?variant=777';
  const option = { id: '407', price: 199, onlineStoreUrl: url, checkout_url: url };
  const sibling = { id: '777', price: 5, checkout_url: wrong };
  const row = { ...selected, variants: [sibling, option], url };
  assert.equal(conflictingVariantFacts(row), false);
  for (const key of ['checkoutUrl', 'online_store_url', 'externalUrl']) {
    assert.equal(conflictingVariantFacts({ ...row, variants: [sibling, { ...option, [key]: wrong }] }), true);
    assert.equal(conflictingVariantFacts({ ...row, selectedVariant: { id: '407', [key]: wrong } }), true);
    assert.equal(conflictingVariantFacts({ ...row, product_payload: {
      seed_data: { snapshot: { [key]: wrong } },
    } }), true);
    assert.equal(conflictingVariantFacts({ [key]: page + '?%76ariant=777' }, 'gid://shopify/ProductVariant/407'), true);
    assert.equal(conflictingVariantFacts({ [key]: url + '&variant=407' }, '407'), true);
    assert.equal(conflictingVariantFacts({ [key]: url + '&selling_plan=9' }, '407'), true);
  }
});
