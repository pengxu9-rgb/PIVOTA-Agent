'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, pending, freeze, validationFor } = require('./helpers/skuReview.cjs');
const { createReviewedSkuLookup } = require('../src/services/catalogSkuPipeline');
const { searchCatalogByName } = require('../src/services/catalogNameSearch');
const { createCatalogProductEvidence } = require('../src/services/catalogProductEvidence');
const source = {
  product_key:'p-1', merchant_id:'merchant-A', source_product_id:'550',
  source_variant_id:'411', sku_key:'s-1', platform:'shopify', brand:'Northwind',
  title:'Northwind AB-250 bottle blue 350 ml',
};
const titles = {
  'zh-Hans':'北风 AB-250 水杯 蓝色 350毫升',
  'zh-Hant':'北風 AB-250 水杯 藍色 350毫升',
  ja:'ノース AB-250 水筒 青色 350ml',
  ko:'노스 AB-250 물병 파란색 350ml',
};
const row = {
  ...source, source_table:'catalog_products', currency:'USD', evidence_market:'US', store_bound:true, semantic_bound:true, vector_only:true,
  canonical_url:'https://panel.example/products/bottle?variant=411', catalog_track:'internal_merchant',
  price:15, availability:'in_stock', inventory_quantity:2,
};
const shard = fixture({market:'US',currency:'USD',revision:'one',records:[{...source,titles}]});
async function read({query='水杯 蓝色 350毫升',rows=[row],options={},deps={},lookup=shard}={}) {
  let calls=0;
  const reads=[];
  const result=await searchCatalogByName({query,market:'US',page_size:10,...options},{
    env:{},catalogProductEvidence:(parsed,scope)=>{calls++;return lookup(parsed,scope);},
    queryWithBudget:(sql,binds)=>{
      reads.push({sql,binds});
      if (sql.includes("'catalog_products'::text AS source_table")) return {rows};
      return {rows:[]};
    },...deps,
  });
  return {result,calls,reads};
}
for (const query of ['水杯 蓝色 350毫升','水杯 藍色 350毫升','水筒 青色 350ml','물병 파란색 350ml']) {
  test('bound localized variant returns only original card facts for '+query,async()=>{
    const {result,calls,reads}=await read({query});
    assert.equal(calls,1);
    assert.ok(reads[0].sql.includes('offer.sku_key'));
    assert.equal(result.products.length,1);
    const p=result.products[0];
    assert.equal(p.title,source.title);
    assert.equal(p.source_variant_id,'411');
    assert.equal(p.price,15);
    assert.equal(p.match_method,'localized_sku');
    assert.equal(p.informational_only,true);
    assert.equal(p.name_match.exact,false);
    assert.equal(p.sku_key,undefined);
    assert.equal(p.native_title,undefined);
  });
}
test('alias and offer cannot be combined across stale bindings or incomplete facts',async()=>{
  for(const change of [{evidence_market:'SG'},{evidence_market:null},{merchant_id:'different'},{source_variant_id:'522'},{sku_key:'s-2'},
    {canonical_url:'https://panel.example/products/bottle?variant=522'},{canonical_url:null},
    {title:'Northwind AB-250 bottle red 350 ml'},{inventory_quantity:0},{semantic_bound:false},
    {source_product_id:'551'},{availability:'out_of_stock'},{currency:'CAD'}]){
    assert.equal((await read({rows:[{...row,...change}]})).result.products.length,0,JSON.stringify(change));
  }
});
test('do not promote any seller title with competing variants or changed model',async()=>{
  const sibling={...source,source_variant_id:'522',sku_key:'s-2',titles};
  const lookup=createCatalogProductEvidence({records:[{...source,titles},sibling],market:'US',currency:'USD',revision:'two'});
  assert.equal((await read({lookup})).result.products.length,0);
  assert.equal((await read({query:'北风 AB-251 水杯 蓝色 350毫升'})).result.products.length,0);
});
test('local model screening works without code entering a SQL parameter',async()=>{
  const {result,reads}=await read({query:'北风 AB-250 水杯 蓝色 350毫升'});
  assert.equal(result.products[0]?.source_variant_id,'411');
  assert.equal(reads.length,1);
  assert.ok(!JSON.stringify(reads[0].binds).includes('AB-250'));
});
test('a literal product outranks a second item via localized evidence',async()=>{
  const native={...row,product_key:'other',title:'水杯 蓝色 350毫升',vector_only:false};
  const {result}=await read({rows:[row,native]});
  assert.deepEqual(result.products.map(p=>p.product_key),['other']);
});
test('request arguments cannot install a lookup and sensitive inputs stay out',async()=>{
  let spoofed=0;
  const {result}=await read({options:{catalogProductEvidence:()=>{spoofed++;}},deps:{catalogProductEvidence:undefined}});
  assert.equal(spoofed,0);
  assert.equal(result.products.length,0);
  for (const query of ['水杯 蓝色 350毫升, passenger: Zed Example','水杯 蓝色 350毫升 zed@example.org']){
    assert.equal((await read({query})).calls,0);
  }
});
const packet=()=>pending({revision:'one',records:[{...source,titles}]});
function compile({review,canonical,translations},readApproval=()=>review,now=()=>10) {
  freeze(review);
  const validation=freeze(validationFor({canonical,translations}));
  return createReviewedSkuLookup({canonical,translations,readApproval,now,readValidation:()=>validation});
}
test('a previously accepted bare lookup cannot confer reviewed status',async()=>{
  const lookup=createCatalogProductEvidence({market:'US',currency:'USD',revision:'one',records:[{...source,titles}]});
  assert.equal((await read({lookup})).result.products.length,0);
});
for(const event of ['revoked','renewed','expired','unavailable']){
  test('retire a loaded snapshot when '+event+' during SQL',async()=>{
    const f=packet();
    let approval=f.review,time=10;
    const lookup=compile(f,()=>{if(approval===false) throw Error('unavailable');return approval},()=>time);
    const {result}=await read({lookup,deps:{queryWithBudget:sql=>{
      if(event==='expired')time=100;
      else approval=event==='renewed'?freeze({...f.review}):event==='revoked'?null:false;
      return {rows:sql.includes('offer.sku_key')?[row]:[]};
    }}});
    assert.equal(result.products.length,0);
    approval=f.review;time=10;
    assert.equal((await read({lookup})).result.products.length,0);
  });
}
test('require registered active store, seller domain and exact approved URL',async()=>{
  for(const change of [{store_bound:false},{store_bound:null},
    {canonical_url:'https://other.example/products/bottle?variant=411'},
    {canonical_url:'https://panel.example/products/shampoo?variant=411'},
    {pivota_canonical_url:'https://unrelated.example/products/bottle?variant=411'}]){
    assert.equal((await read({rows:[{...row,...change}]})).result.products.length,0);
  }
});
test('require exact immutable approval shapes, no implicit or computed grants',()=>{
  const malformed=[
    p=>{p.revoked=true;},p=>{Object.defineProperty(p,'other',{value:1});},
    p=>{delete p.active;Object.setPrototypeOf(p,{active:true});},
    p=>{Object.defineProperty(p,'active',{get:()=>true,enumerable:true});},
    p=>{p.authority.revoked=true;},p=>{p.listings.extra=true;},
    p=>{p.listings[0].withdrawn=true;},p=>{p.listings[0].canonical_url+='&variant=411';},
    p=>{p.store_host='pivota-review-demo-3.myshopify.com';},
    p=>{p.purpose='purchase';},p=>{p.authority.enabled=false;}
  ];
  for(const mutate of malformed){
    const f=packet();mutate(f.review);assert.throws(()=>compile(f),TypeError);
  }
});
test('modified locale or model text is never silently approved on import',()=>{
  const f=packet();
  f.translations[0].native_title='北风 AB-250 洗发水 蓝色 350毫升';
  assert.throws(()=>compile(f),/feed mismatch/);
});

test('private reviewed model text stays outside exact title and prefix SQL', async () => {
  const {result, reads} = await read({query:'AB-250 水杯 蓝色 350毫升'});
  assert.equal(result.products[0]?.source_variant_id, '411');
  assert.equal(reads.length, 1);
  assert.match(reads[0].sql, /p.product_key = ANY/);
  assert.doesNotMatch(reads[0].sql, /exact_names|name_norm LIKE/);
  assert.doesNotMatch(JSON.stringify(reads[0].binds), /250|水杯|蓝色|350/);
});
