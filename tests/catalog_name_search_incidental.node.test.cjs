'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {computeNameMatch, parseNameSearchQuery} = require('../src/services/catalogNameSearch');

for (const [query, unrelated, related] of [
  ['minimalist watch', 'Watch The Stars Hydrating Serum', 'Gold Watch with Crystal Dial'],
  ['picture frame', 'In Frame Sculpting Brow Gel', 'Oak Frame for Photographs'],
  ['office desk', 'Desk Essentials Hand Cream', 'Executive Desk with Organizer'],
  ['travel mirror case', 'Mirror Case Morning Face Oil', 'Travel Mirror Case'],
]) {
  test('do not use a product word incidentally in a different product title for ' + query, () => {
    const parsed = parseNameSearchQuery(query);
    for (const source_table of ['catalog_products', 'external_product_seeds']) {
      assert.ok(computeNameMatch({title:related, source_table}, parsed));
      assert.equal(computeNameMatch({title:unrelated, source_table}, parsed), null);
    }
  });
}

test('prefer an intact product phrase only after stock and stronger matches', async () => {
  const {searchCatalogByName} = require('../src/services/catalogNameSearch');
  const product = (product_key, title, stock = 2) => ({
    product_key, source_product_id: product_key, title, platform: 'external_seed',
    price: 25, currency: 'USD', inventory_quantity: stock,
    availability: stock ? 'in_stock' : 'out_of_stock',
    canonical_url: 'https://example.test/products/' + product_key,
  });
  async function first(stock, extra = []) {
    const rows = [
      product('a', 'Night Repair Retinol Plus Cream'),
      product('b', 'Retinol Renewal Night Cream', stock), ...extra,
    ];
    const result = await searchCatalogByName({query: 'retinol night cream', market: 'US'}, {
      env:{}, queryWithBudget: async sql => ({rows: sql.includes('FROM catalog_products p') ? rows : []}),
    });
    return result.products[0]?.product_key;
  }
  assert.equal(await first(2), 'b');
  assert.equal(await first(0), 'a');
  assert.equal(await first(2, [product('c', 'Retinol Night Cream')]), 'c');
});

test('do not turn format or descriptive words into a new product identity', () => {
  for (const [query, title] of [
    ['minimalist watch', 'Steel Watch Water Resistant'],
    ['mineral sunscreen', 'Daily Sunscreen Gel'],
    ['matte eyeliner', 'Eyeliner Gel Waterproof'],
    ['office desk', 'Oak Desk with Lamp'],
  ]) assert.ok(computeNameMatch({title}, parseNameSearchQuery(query)), title);
});
