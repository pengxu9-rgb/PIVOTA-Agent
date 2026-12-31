'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchCatalogByName, parseNameSearchQuery } = require('../src/services/catalogNameSearch');
const { compoundIndex, productConcepts } = require('../src/services/catalogProductConcepts');

async function search(query, rows, input = {}) {
  const calls = [];
  const result = await searchCatalogByName({ query, market: 'US', ...input }, {
    env: {},
    queryWithBudget: async (sql, params) => {
      calls.push(params);
      return { rows: rows.map((row, i) => ({
        product_key: 'p' + i, source_product_id: 'p' + i, merchant_id: 'north',
        platform: 'shopify', canonical_url: 'https://demo.example/products/p' + i,
        price: 10, currency: 'USD', inventory_quantity: 2, availability: 'in_stock',
        ...row,
      })).filter((_, i) => !!rows[i].seed === (calls.length === 2)) };
    },
  });
  return { calls, products: result.products };
}

for (const [query, title] of [
  ['black smart watch', 'Black Smartwatch'],
  ['black smartwatch', 'Black Smart Watch'],
  ['green cuttingboard', 'Green Cutting Board'],
  ['red dog bed', 'Red Dogbed'],
  ['red phone case', '红色 Phone Case'],
  ['stainless steel water bottle', '不鏽鋼 Water Bottle'],
  ['stainless steel water bottle', '不锈钢 Water Bottle'],
  ['black smart watch', '검정색 Smartwatch'],
  ['black shirt', 'ブラック Shirt'],
  ['red lipstick', 'レッド Lipstick'],
]) {
  test('product equivalence preserves the original title and never claims exact identity: ' + title, async () => {
    const { calls, products } = await search(query, [{ title }], { in_stock_only: true, price_max: 11 });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].some(p => Array.isArray(p) && p.includes(title.toLowerCase())));
    const first = products[0];
    assert.equal(first.title, title);
    assert.equal(first.name_match.exact, false);
    assert.equal(first.name_match.tier, 2);
    assert.equal(first.name_match.modifier_hits, first.name_match.modifier_total);
    assert.equal(first.price, 10);
  });
}

test('title aliases cannot displace a literal match or bypass price and stock constraints', async () => {
  const rows = [{title:'Black Smartwatch'}, {title:'Black Smart Watch'}];
  assert.equal((await search('black smart watch', rows)).products[0].title, 'Black Smart Watch');
  for (const opts of [{price_max: 9}, {price_min: 12}]) {
    assert.deepEqual((await search('black smart watch', rows, opts)).products, []);
  }
  const sold = { ...rows[0], inventory_quantity:0, availability:'sold_out' };
  assert.deepEqual((await search('black smart watch', [sold], {in_stock_only:true})).products, []);
});

test('no counterpart, incomplete phrase, category cousin, accessory, negation or borrowed evidence', async () => {
  for (const title of ['Black Watch','Not Black Smartwatch','Black Smartwatch Case','Blue Smartwatch',
    'Smartwatch','Black Smartwatch Charger','Black Smartwatch XL','Smartwatches for Black']) {
    const row = {title, brand:'Black', name_norm:'black smartwatch', description:'Black Smart Watch'};
    assert.deepEqual((await search('black smart watch', [row])).products, [], title);
  }
  for (const title of ['ブラック白 Shirt','ブラック Shirt Bag','白色 Shirt','Not ブラック Shirt']) {
    const {products} = await search('black shirt', [{title}]);
    assert.ok(!products.length || !products[0].name_match.modifier_hits, title);
  }
});

test('collision and public-query gates suppress alternate candidate generation', () => {
  const index = compoundIndex(['smart watch','sun screen','suns creen']);
  assert.equal(index.get('sunscreen'), null);
  const ordinary = parseNameSearchQuery('black smartwatch');
  assert.equal(productConcepts(ordinary, index, true), null);
  for (const text of ['black smartwatch 20mm','black smartwatch without case','black smartwatch 2 pack',
    'black smartwatch for kids','not black smartwatch','black smartwatch, large']) {
    const parsed = parseNameSearchQuery(text);
    if (!parsed) continue;
    parsed.exactCatalogName = parsed.normalizedFull;
    assert.equal(productConcepts(parsed, index, true), null, text);
  }
});

test('a selected variant conflict cannot be reversed by an alternate title', async () => {
  const row = {title:'Black Smartwatch', canonical_url:'https://demo.example/products/p?variant=999',
    source_variant_id:'101',product_payload:{ variants:[{id:'101',price:10,currency:'USD',available:true}] }};
  assert.deepEqual((await search('black smart watch', [row])).products, []);
});

test('option data without the requested SKU evidence never establishes an alternate title', async () => {
  const variant = {id:'101', price:10, currency:'USD', available:true};
  const base = {title:'Black Smartwatch', source_variant_id:'101'};
  for (const product_payload of [
    {variants:[variant]},
    {variants:[{...variant, options:{color:'Blue'}}]},
    {listed_options:[{name:'color', values:['Black','Blue']}]},
    {variants_incomplete:true,variants:[variant]},
  ]) assert.deepEqual((await search('black smart watch', [{...base, product_payload}])).products, []);
});

test('unlinked seed identity needs the actual title and never borrows search_text', async () => {
  const base = { seed:true, external_product_id:'item',id:'item',price_amount:10,price_currency:'USD',
    search_text:'black smartwatch',seed_data:{} };
  const ok = await search('black smart watch', [{...base,title:'Black Smartwatch'}]);
  assert.equal(ok.products[0].source_table, 'external_product_seeds');
  assert.equal(ok.products[0].name_match.exact, false);
  assert.deepEqual((await search('black smart watch', [{...base,title:'Red Charger'}])).products, []);
});
