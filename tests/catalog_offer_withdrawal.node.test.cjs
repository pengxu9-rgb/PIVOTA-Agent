'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {searchCatalogByName} = require('../src/services/catalogNameSearch');
const {createInMemoryQueryWithBudget} = require('../src/services/catalogNameSearchEval');

async function run(product, offer) {
  const title = 'Northwind USB cable 3 m';
  const fixture = {catalog_products:[{
    product_key:'p', merchant_id:'merch_A', platform:'shopify', sync_status:'live',
    title, brand:'Northwind', canonical_url:'https://panel.example/products/p?variant=411',
    offers:[{source_variant_id:'411', price:10, currency:'USD', market:'US', inventory_quantity:10, ...offer}],
    ...product,
  }]};
  const simulate = createInMemoryQueryWithBudget(fixture);
  let sql;
  const result = await searchCatalogByName({query:title, market:'US'}, {env:{},
    queryWithBudget:(text,params)=>{
      if(text.includes('FROM catalog_products p')) sql ??= text;
      return simulate(text,params);
    }});
  assert.ok(sql);
  for(const clause of ['p.suppression_reason IS NULL','o.suppression_reason IS NULL',
    's.suppression_reason IS NULL',"p.sync_status = 'live'",'o.merchant_id = p.merchant_id',
    's.sku_key IS NOT NULL','s.product_key = p.product_key','s.platform = p.platform',
    's.merchant_id = p.merchant_id','s.source_product_id = p.source_product_id']) {
    assert.ok(sql.includes(clause),clause);
  }
  assert.ok(!result.metadata?.primary_recall_degraded);
  return result.products.length;
}
test('live Shopify variant can be shown', async()=>assert.equal(await run({},{}),1));
for(const [label,p,o] of [
  ['product reason',{suppression_reason:'hold'},{}],
  ['unknown sync',{sync_status:null},{}],
  ['offer reason',{},{suppression_reason:'hold'}],
  ['SKU reason',{},{sku_suppression_reason:'hold'}],
  ['offer seller',{},{merchant_id:'B'}],
  ['SKU seller',{},{sku_merchant_id:'B'}],
  ['SKU parent',{},{sku_product_key:'b'}],
]) test('withdraw Shopify candidate on '+label,async()=>assert.equal(await run(p,o),0));
