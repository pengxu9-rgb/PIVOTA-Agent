'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {searchCatalogByName, parseNameSearchQuery, computeNameMatch} = require('../src/services/catalogNameSearch');

function product(id, title, extra={}) {
  return {
    product_key:id, source_product_id:id, title, source_table:'catalog_products',
    platform:'external_seed', availability:'in_stock', currency:'USD', price:14, inventory_quantity:3,
    canonical_url:'https://example.test/products/'+id, ...extra,
  };
}
async function rank(query, products) {
  const response = await searchCatalogByName({query,market:'US'},{
    env:{}, queryWithBudget:async sql=>({rows:sql.includes('FROM catalog_products p') ? products : []}),
  });
  assert.equal(response.success,true);
  return response.products;
}
const match = (query, title) => computeNameMatch(product('p',title), parseNameSearchQuery(query));

test('product identity is required before matching a trailing attribute, even with sparse results',async()=>{
  for (const [query,head,title,decoy] of [
    ['long lasting liquid lipstick nude','lipstick','Velvet Liquid Lipstick – Nude','Nude Nail Polish'],
    ['cream blush berry','cream blush','Soft Berry Cream Blush','Berry Lip Oil'],
    ['concealer medium warm','concealer','Medium Warm Concealer','Face Palette – Warm'],
    ['foundation shade for olive skin','foundation','Olive Skin Foundation','Shade Matching Card'],
  ]) {
    assert.equal(parseNameSearchQuery(query).headPhrase,head);
    assert.deepEqual(await rank(query,[product('a',decoy)]),[]);
    const found=await rank(query,[product('a',decoy),product('b',title)]);
    assert.deepEqual(found.map(p=>p.product_id),['b']);
  }
  assert.equal(match('foundation shade for olive skin','Foundation Shade Matching Card'),null);
  assert.equal(match('concealer medium warm','Warm Concealer'),null);
});

test('an accessory or a second product noun remains the head',()=>{
  for (const [query,head] of [
    ['lipstick case','case'],['lipstick remover','remover'],['lipstick brush','brush'],
    ['watch band','band'],['board game','game'],['notebook journal','journal'],['lipstick primer','primer'],
  ]) assert.equal(parseNameSearchQuery(query).headPhrase,head,query);
});

test('a base title has no claim to exactness for a requested clause, amount or bundle',async()=>{
  for (const [query,base] of [
    ['serum for fine lines','Serum'],['electric shaver for men','Electric Shaver'],
    ['nail polish set','Nail Polish'],['sunscreen SPF 50','Sunscreen'],
  ]) assert.equal(Boolean(match(query,base)?.exact),false,query);
  const found=await rank('serum for fine lines',[
    product('a','Serum'),product('b','Daily Serum for Fine Lines'),product('c','Serum for Fine Lines'),
  ]);
  assert.deepEqual(found.map(p=>p.product_id),['c','b']);
  assert.equal(found[0].name_match.exact,true);
});

test('a negated positive claim or an incidental mention cannot promote an unrelated item',()=>{
  for(const [query,title] of [
    ['retinol serum','Retinol-Free Serum'],['fragrance lotion','Lotion Without Fragrance'],
    ['whole bean coffee','Body Scrub with Coffee'],['linen shirt','Deep Eyeliner — Wet T-Shirt'],
  ]) assert.equal(match(query,title),null,query);
  assert.ok(match('Northwind 40 Proof Salt Spray','Northwind 40 Proof Salt Spray'));
  assert.ok(match('Anti-Aging Serum','Anti-Aging Serum'));
});

const variant = (id, color, extra={}) => ({
  variant_id:id, price:14,currency:'USD', available:true, selected_options:[{name:'Color',value:color}], ...extra,
});
const bound = (id, variants, extra={}) => product(id,'Velvet Lipstick',{
  source_variant_id:'411',product_payload:{variants,variant_count:variants.length},canonical_url:'https://example.test/products/'+id+'?variant=411',...extra,
});
test('only the selected SKU can confirm an option, without exposing internal evidence',async()=>{
  const hit=bound('z',[variant('411','Red'),variant('422','Black')]);
  const sibling=bound('a',[variant('411','Black'),variant('422','Red')]);
  const found=await rank('red lipstick',[sibling,product('b','Everyday Lipstick'),hit]);
  assert.deepEqual(found.map(p=>[p.product_id,p.source_variant_id,p.price]),[['z','411',14]]);
  assert.equal(found[0].name_match.modifier_hits,1);
  assert.equal(JSON.stringify(found).includes('selected_options'),false);
  assert.deepEqual(await rank('red lipstick',[sibling]),[]);
});

test('ambiguous, unavailable, cross-host or mismatched offer evidence cannot complete a modifier',()=>{
  const ask=parseNameSearchQuery('red lipstick');
  const red=variant('411','Red');
  for(const bad of [
    [red,red],[variant('422','Red')],[variant('411','Red',{price:4})],
    [variant('411','Red',{currency:'GBP'})],[variant('411','Red',{available:false})],
    [variant('411','Red',{url:'https://other.test/products/item?variant=411'})],
    [variant('411','Red',{id:'422'})],[null, red],[red, variant('422','Black',{id:'411'})],
    [variant('411','Red',{price_amount:8})],[variant('411','Red',{price_currency:'GBP'})],
    [variant('411','Red',{onlineStoreUrl:'https://example.test/products/item?variant=422'})],
    [variant('411','Red',{url:'https://example.test/products/item?variant=422'})],
    [variant('411','Red',{held:true})],[variant('411','Red',{merchant_id:'wrong'})],
  ]) assert.equal(computeNameMatch(bound('item',bad),ask)?.modifier_hits??0,0);
  for (const flags of [
    {variants_incomplete:true}, {variant_count:2}, {complete:false}, {selected_variant_id:'422'},
    {variants_page_info:{has_next_page:true}}, {snapshot:{variants:[red]}},
  ]) {
    const item=bound('item',[red]);
    Object.assign(item.product_payload,flags);
    if(flags.snapshot) item.product_payload.seed_data=flags;
    assert.equal(computeNameMatch(item,ask)?.modifier_hits??0,0);
  }
});

test('an exact product still leads, seller and availability tie-breaks stay in effect', async()=>{
  const connected={catalog_track:'internal_merchant',merchant_id:'seller'};
  const found=await rank('blue bag',[
    product('a','Sky Blue Bag',connected),product('b','Sky Blue Bag',{availability:'out_of_stock'}),
    product('c','Sky Blue Bag'),product('d','Blue Bag',connected),
  ]);
  assert.deepEqual(found.map(p=>p.product_id),['d','c','b','a']);
});
