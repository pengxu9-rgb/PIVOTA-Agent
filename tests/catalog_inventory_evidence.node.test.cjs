'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNameSearchQuery, computeNameMatch, searchCatalogByName } = require('../src/services/catalogNameSearch');

function listing(title = 'Matte Lipstick') {
  const variants = ['Red', 'Blue'].map((value, i) => ({
    variant_id: String(411 + i), price: 14, currency: 'USD', available: true,
    selected_options: [{ name: 'Color', value }],
  }));
  return {
    title, source_table: 'catalog_products', platform: 'external_seed', merchant_id: 'seller',
    product_key: 'abc', source_product_id: 'abc', source_variant_id: '411',
    price: 14, currency: 'USD', availability: 'in_stock', inventory_quantity: 3,
    canonical_url: 'https://example.test/products/abc?variant=411',
    product_payload: { variants, variant_count: variants.length },
  };
}
function mapped() {
  const item = listing();
  for (const sku of item.product_payload.variants) delete sku.selected_options;
  item.product_payload.listed_options = {
    options: [{name: 'Colour', values: ['Red', 'Blue']}],
    all_values_seen: true, variants: {'411': ['Red'], '412': ['Blue']},
  };
  return item;
}
const match = (item, query = 'matte red lipstick') => computeNameMatch(item, parseNameSearchQuery(query));
const full = (item, query) => match(item, query)?.tier >= 2;

test('title and pinned SKU together prove all attributes without changing identity or exactness', async () => {
  const item = listing();
  const decoy = { ...listing(), product_key: 'xyz', source_product_id: 'xyz',
    canonical_url: 'https://example.test/products/xyz', product_payload: null, source_variant_id: null };
  const found = await searchCatalogByName({query: 'matte red lipstick', market: 'US'}, {
    env: {}, queryWithBudget: async sql => ({rows: sql.includes('FROM catalog_products p') ? [decoy, item] : []}),
  });
  assert.equal(found.success, true);
  const first = found.products[0];
  assert.equal(first.product_id, 'abc');
  assert.equal(first.source_variant_id, '411');
  assert.equal(first.price, 14);
  assert.equal(first.name_match.tier, 2);
  assert.equal(first.name_match.modifier_hits, 2);
  assert.equal(first.name_match.exact, false);
  assert.doesNotMatch(JSON.stringify(found.products), /selected_options|listed_options|Blue|412/);
  assert.equal(match(listing('Matte Red Lipstick')).tier, 3);
  assert.equal(match(listing('Matte Nail Polish')), null);
  assert.equal(full(listing(), 'velvet matte red lipstick'), false);
});

test('typed material, multiword color and trailing shade use complete values from one SKU', () => {
  const item = listing('Black Belt');
  item.product_payload.variants.forEach((sku, i) => {
    delete sku.selected_options;
    sku.options = {Material: i ? 'Linen' : 'Leather'};
  });
  assert.equal(full(item, 'black leather belt'), true);
  const seed = listing('Liquid Lipstick');
  seed.seed_data = { snapshot: seed.product_payload };
  delete seed.product_payload;
  for (const sku of seed.seed_data.snapshot.variants) {
    sku.variant_attributes = {selected_options: [{name: 'Shade', value: sku.variant_id === '411' ? 'Rose Gold' : 'Berry'}]};
    delete sku.selected_options;
  }
  assert.equal(full(seed, 'rose gold liquid lipstick'), true);
  assert.equal(full(seed, 'rose liquid lipstick'), false);
  assert.equal(full(listing('Liquid Lipstick'), 'liquid lipstick red'), true);
});

test('a complete, witnessed supplier option mapping identifies only the selected row', () => {
  const item = mapped();
  assert.equal(full(item), true);
  assert.equal(full(item, 'red lipstick'), true);
  assert.equal(full(item, 'matte blue lipstick'), false);
  for (const change of [
    (m) => { m.all_values_seen = false; },
    (m) => { m.options[0].values.push('Black'); },
    (m) => { m.options[0].name = 'Custom'; },
    (m) => { delete m.variants['412']; },
    (m) => { m.variants['411'] = ['Purple']; },
    (m, rows) => { rows[0].selected_options = [{name: 'Color', value: 'Blue'}]; },
  ]) {
    const copy = mapped();
    change(copy.product_payload.listed_options, copy.product_payload.variants);
    assert.equal(full(copy), false, String(change));
  }
});

test('missing, contradictory or unscoped facts never complete a mixed match', () => {
  for (const change of [
    (r) => { r.source_variant_id = null; },
    (r) => { r.product_payload.variant_count = 3; },
    (r) => { r.product_payload.complete = false; },
    (r) => { r.product_payload.variant_id = '412'; },
    (r) => { r.product_payload.merchant_id = 'elsewhere'; },
    (r) => { r.product_payload.product_id = 'other'; },
    (r) => { r.product_payload.options = [{name: 'Color', values: ['Blue']}]; },
    (r) => { r.product_payload.seed_data = {listed_options: {}}; },
    (r) => { r.product_payload.selected_variant_id = '412'; },
    (r) => { r.title = 'Matte Blue Lipstick'; },
    (r) => { r.title = 'Matte Lipstick'; r.source_variant_id = '412'; },
    (r, sku) => { sku.price = 1; },
    (r, sku) => { sku.currency = 'JPY'; },
    (r, sku) => { sku.inventory_quantity = 0; },
    (r, sku) => { sku.available = false; },
    (r, sku) => { sku.merchant_id = 'different'; },
    (r, sku) => { sku.checkout_url = 'https://example.test/products/abc?variant=412'; },
    (r, sku) => { sku.options = {Color: 'Blue'}; },
    (r, sku) => { sku.selected_options.push({name: 'Colour', value: 'Blue'}); },
    (r, sku) => { sku.selected_options.push({name: 'Finish', value: 'Glossy'}); },
    (r, sku) => { sku.selected_options[0].name = 'Custom'; },
    (r, sku) => { sku.selected_options[0].label = 'Blue'; },
    (r, sku) => { delete sku.selected_options; sku.description = 'Red'; r.product_payload.color = 'Red'; },
  ]) {
    const item = listing();
    change(item, item.product_payload.variants[0]);
    assert.equal(full(item), false, String(change));
  }
  assert.equal(full(listing('Matte-Free Lipstick')), false);
  assert.equal(full(listing('Matte Lipstick'), 'retinol matte red lipstick'), false);
});

test('an option on one axis cannot erase an explicit contradiction on another', () => {
  const item = listing();
  for (const row of item.product_payload.variants) {
    row.selected_options = [{name: 'Color', value: 'Blue'}, {name: 'Scent', value: 'Red'}];
  }
  assert.equal(full(item), false);
  for (const row of item.product_payload.variants) {
    row.selected_options = [{name: 'Color', value: 'Red'}, {name: 'Finish', value: 'Glossy'}];
  }
  assert.equal(full(item), false);
});

async function searchPinned(item, query = 'red lipstick') {
  const answer = await searchCatalogByName({query,market:'US',currency:'USD'}, {
    env:{},queryWithBudget:async sql=>({rows:sql.includes('FROM catalog_products p')?[item]:[]}),
  });
  assert.equal(answer.success,true);
  return answer.products;
}

for (const [field, patch] of Object.entries({
  merchant: {merchant_id:'other'}, parent: {product_id:'other'},
  variant: {variant_id:'412'}, source: {source_variant_id:'412'}, camel:{variantId:'412'},
  nestedSeller:{seed_data:{merchant_id:'other'}}, nestedOptions:{seed_data:{listed_options:{}}},
  snapshotSeller:{seed_data:{snapshot:{merchant_id:'other'}}},
  snapshotVariant:{seed_data:{snapshot:{selectedVariantId:'412'}}},
  directOptions:{selected_options:[{name:'Color',value:'Blue'}]},
  sourceCamel:{sourceVariantId:'412'}, nestedShopify:{seed_data:{shopify_variant_id:'412'}},
  competingMenu:{listed_options:{options:[{name:'Color',values:['Blue']}]}},
})) test('conflicting '+field+' rejects direct and mixed selected-option matches', async()=>{
  const item=listing();
  Object.assign(item.product_payload,patch);
  for (const query of ['red lipstick','matte red lipstick']) {
    assert.equal(match(item,query),null);
    assert.deepEqual(await searchPinned(item,query),[]);
  }
});

test('reject competing selected option sources even when one would match exactly',async()=>{
  for (const extra of [{options:{Color:'Blue'}}, {variant_attributes:{selected_options:[{name:'Color',value:'Blue'}]}},
    {selected_options:[{name:'Color',value:'Red'},{name:'Colour',value:'Blue'}]},
    {option_name:'Color',option_value:'Blue'}, {option1:'Blue'}, {selectedOptions:[{name:'Color',value:'Blue'}]}]) {
    const item=listing();
    Object.assign(item.product_payload.variants[0],extra);
    assert.deepEqual(await searchPinned(item),[]);
  }
});

test('single-source exact option survives absent or consistent identity restatements',async()=>{
  for (const patch of [{}, {merchant_id:'seller',product_id:'abc',source_variant_id:'411'}]) {
    const item=listing();
    Object.assign(item.product_payload,patch);
    const [card]=await searchPinned(item);
    assert.equal(card.name_match.tier,2);
    assert.equal(card.source_variant_id,'411');
    assert.equal(card.price,14);
  }
});

test('identity aliases agree independently at every level, even beside a matching alias', async()=>{
  const parents = [p => p, p => p.seed_data = {}, p => (p.seed_data = {snapshot:{}}).snapshot,
    p => p.variants[0]];
  const ids = {merchant_id:'seller',merchantId:'seller',product_id:'abc',productId:'abc',
    source_product_id:'abc',sourceProductId:'abc',product_key:'abc',productKey:'abc',
    sku_key:'sku411',skuKey:'sku411'};
  for (const parent of parents) {
    for (const key of Object.keys(ids)) {
      const item = {...listing(),sku_key:'sku411'};
      Object.assign(parent(item.product_payload),ids,{[key]:'different'});
      assert.equal(match(item,'red lipstick'),null,key);
      assert.deepEqual(await searchPinned(item),[],key);
    }
    const item = {...listing(),sku_key:'sku411'};
    Object.assign(parent(item.product_payload),ids,{vendor:'brand',brand:'brand'});
    assert.equal((await searchPinned(item))[0].name_match.tier,2);
  }
});
