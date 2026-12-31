'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCatalogProductEvidence: build, boundProductEvidence: bound } =
  require('../src/services/catalogProductEvidence');
const { parseNameSearchQuery: parse } = require('../src/services/catalogNameSearch');

const scope = {market:'US',currency:'USD'};
const source = {
  product_key:'p-1', merchant_id:'merchant-A', source_product_id:'550',
  source_variant_id:'411', sku_key:'s-1', platform:'shopify', brand:'Northwind',
  title:'Northwind AB-250 bottle 350 ml blue',
};
const titles = {
  'zh-Hans':'北风 AB-250 水杯 蓝色 350毫升',
  'zh-Hant':'北風 AB-250 水杯 藍色 350毫升',
  ja:'ノース AB-250 水筒 青色 350ml',
  ko:'노스 AB-250 물병 파란색 350ml',
};
const seller = () => ({...source,titles:{...titles}});
const sibling = () => ({...seller(),sku_key:'s-2',source_variant_id:'522'});
const shard = (...records) => build({...scope,revision:'v1',records});
const row = {...source,source_table:'catalog_products',_semantic_bound:true,currency:'USD'};

for (const [locale,text] of [
  ['zh-Hans','帮我找北风 AB-250 水杯 蓝色 350毫升'],
  ['zh-Hant','北風 AB-250 水杯 藍色 350毫升'],
  ['ja','Northwind AB-250 水筒の青色（３５０ml）を探しています'],
  ['ko','노스 AB-250 물병 파란색 350ml 찾아줘'],
]) test('binds native title to English SKU without query locale '+locale, () => {
  const [entry] = shard(seller())(parse(text),scope);
  assert.ok(bound(entry,row,scope));
  assert.equal(entry.native_title,titles[locale]);
  assert.equal(entry.title,source.title);
  assert.equal(entry.source_variant_id,'411');
  assert.equal(entry.locale,locale);
});

test('no fallback on untranslated, conflicting or partial query constraints', () => {
  const lookup = shard(seller());
  for(const text of [
    'bottle 350 ml blue','水杯 红色 350毫升','水杯 蓝色 35毫升','水杯 蓝色 350克',
    '水筒 青色 350.5ml','물병 파란색 350ml 2개입','Northwind AB-25 水筒 青色 350ml',
    'Elsewhere AB-250 水杯 蓝色 350毫升','AB-250 水杯 青色 350毫升',
  ]) assert.deepEqual(lookup(parse(text),scope),[],text);
});

test('an equally supported alternative in any script blocks the entire result', () => {
  const a = seller(), b = sibling();
  b.titles = {ja:titles['zh-Hans']};
  for (const records of [[a,b],[b,a]]) {
    assert.deepEqual(shard(...records)(parse('水杯 蓝色 350毫升'),scope),[]);
  }
  a.titles['zh-Hant'] = a.titles['zh-Hans'];
  assert.equal(shard(a)(parse('水杯 蓝色 350毫升'),scope).length,1);
});

test('invalid or contradictory input fails the build instead of hiding a conflicting seller', () => {
  for(const patch of [
    {sku_key:'s-1'},{source_variant_id:'411'},{merchant_id:'B'},{source_product_id:'777'},
    {product_key:'p-2'},{source_variant_id:'default'},{sku_key:'a::canonical'},
    {market:'CA'},{currency:'SGD'},{platform:'external_seed'}, {revision:'v0'},
    {titles:{en:'different'}},{titles:{ko:'bad\nrecord'}},{title:'하늘'},
  ]) assert.throws(()=>shard(seller(),{...sibling(),...patch}),TypeError);
});

test('titles and keys are copied, private and immutable', () => {
  const orig = {...seller(), price:0.01, inventory_quantity:500, checkout_url:'https://example.invalid'};
  const lookup = shard(orig);
  orig.titles.ko = '다른 상품';
  orig.merchant_id = 'mutated';
  const [entry] = lookup(parse('물병 파란색 350ml'),scope);
  assert.equal(entry.native_title,titles.ko);
  assert.ok(bound(entry,row,scope));
  assert.throws(()=>{entry.merchant_id='wrong';},TypeError);
  for(const k of ['titles','price','inventory_quantity','checkout_url'])assert.equal(entry[k],undefined);
});

test('refuses drift in source, exact SKU, title, seller, eligibility or market', () => {
  const lookup=shard(seller());
  const parsed=parse('水杯 蓝色 350毫升');
  const [entry]=lookup(parsed,scope);
  for (const field of Object.keys(source)) assert.equal(bound(entry,{...row,[field]:'wrong'},scope),false,field);
  for (const patch of [{_semantic_bound:false},{_variant_conflict:true},{source_table:'external_product_seeds'},{currency:'GBP'}])
    assert.equal(bound(entry,{...row,...patch},scope),false);
  assert.equal(bound({...entry},row,scope),false);
  assert.equal(bound(null,row,scope),false);
  for(const other of [{market:'CA',currency:'USD'},{market:'US',currency:'EUR'},{}]) {
    assert.deepEqual(lookup(parsed,other),[]);
    assert.equal(bound(entry,row,other),false);
  }
});

test('never resolves a query by truncating its posting list', () => {
  const records=Array.from({length:1025},(_,i)=>({...seller(),source_variant_id:String(2000+i),
    sku_key:'sku-'+i, titles:{ko:'물병 '+(i===0?'파란색':'빨간색')+' 350ml'}}));
  assert.deepEqual(shard(...records)(parse('물병 350ml'),scope),[]);
  // A narrower posting proves the blue option within the same broad family.
  assert.equal(shard(...records)(parse('물병 파란색 350ml'),scope)[0].source_variant_id,'2000');
});

test('private model predicate disambiguates only different models', () => {
  const { localModelQuery } = require('../src/services/catalogSearchQuery');
  const model = localModelQuery('Northwind AB-250 水杯 蓝色 350毫升');
  assert.ok(model);
  assert.doesNotMatch(model.query,/AB-250/);
  const parsed = parse(model.query);
  const second = { ...sibling(), title:source.title.replace('AB-250','AB-251'),
    titles:{'zh-Hans':titles['zh-Hans'].replace('AB-250','AB-251')} };
  const check = {...scope, matchesModel:model.matches};
  for(const pair of [[seller(),second],[second,seller()]]) {
    const lookup=shard(...pair);
    assert.deepEqual(lookup(parsed,scope),[]);
    assert.equal(lookup(parsed,check)[0].source_variant_id,'411');
  }
  assert.deepEqual(shard(seller(),sibling())(parsed,check),[]);
  assert.deepEqual(shard(second)(parsed,check),[]);
});

test('invalid or inexact model checks cannot disambiguate an SKU', () => {
  const lookup=shard(seller());
  const parsed=parse('水杯 蓝色 350毫升');
  for (const matchesModel of [true,null,{},()=>false,()=>null,()=>1,()=>({}),()=>{throw Error();}])
    assert.deepEqual(lookup(parsed,{...scope,matchesModel}),[]);
  let called=0;
  assert.equal(lookup(parsed,{...scope,matchesModel:r=>{
    called++;
    assert.deepEqual(r,{source_table:'catalog_products',source_variant_id:'411',title:titles['zh-Hans'],brand:source.brand});
    return true;
  }}).length,1);
  assert.equal(called,1);
});
