'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {pending,validationFor,freeze}=require('./helpers/skuReview.cjs');
const {createReviewedSkuLookup}=require('../src/services/catalogSkuPipeline');
const {searchCatalogByName,parseNameSearchQuery}=require('../src/services/catalogNameSearch');
const scope={market:'US',currency:'USD'};
const sku={merchant_id:'merchant-A',platform:'shopify',source_product_id:'550',product_key:'p-x',
  sku_key:'sku-x',source_variant_id:'411',title:'Northwind AB-250 bottle blue 350 ml',brand:'Northwind',
  titles:{'zh-Hans':'北风 AB-250 水杯 蓝色 350毫升'}};
function setup(records=[sku]) {
  const f=pending({revision:'v1',records});
  const state={validation:validationFor(f),time:10};
  const build=()=>createReviewedSkuLookup({...f,readApproval:()=>freeze(f.review),
    readValidation:()=>freeze(state.validation),now:()=>state.time});
  return {state,build};
}
const query='水杯 蓝色 350毫升';
const find=(lookup,q=query)=>lookup(parseNameSearchQuery(q),scope).length;
test('withhold where no independent validator exists',()=>{
  const {build,state}=setup();
  state.validation=null;
  assert.throws(build,TypeError);
});
test('valid scoped evidence and unchanged translation survive',()=>{
  const {build}=setup();
  assert.equal(find(build()),1);
});
test('identity and approval scopes must be independent',()=>{
  for(const prop of [{active:false},{revision:'v2'},{merchant_id:'other'},{platform:'other'},
    {market:'SG'},{currency:'CAD'},{purpose:'lookup'},{validation_id:'offline'},{expires_at:10},
    {valid_from:11},{model_revision:'unknown'},{unexpected:true}]) {
    const {state,build}=setup(); Object.assign(state.validation,prop);assert.throws(build,TypeError);
  }
});
test('altered validation rows, duplicates and rollovers are withheld',()=>{
  for(const op of [v=>v.rows.push(v.rows[0]),v=>{v.rows[0].score=NaN},v=>{v.rows[0].pass='yes'},
    v=>{v.rows[0].category='yes'},v=>{Object.defineProperty(v.rows[0],'pass',{get(){return true;}})}]){
    const {state,build}=setup();op(state.validation);assert.throws(build,TypeError);
  }
  for(const op of [v=>v.rows.pop(),v=>{v.rows[0].native_title_sha256='f'.repeat(64)},
    v=>{v.rows[0].canonical_digest='a'.repeat(64)},v=>{v.rows[0].sku_key='other'},
    v=>{v.rows[0].locale='ko'},v=>{v.rows[0].category='conflict'}]){
    const {state,build}=setup();op(state.validation);assert.equal(find(build()),0);
  }
});
test('model thresholds cannot be bypassed by a positive flag',()=>{
  const {state,build}=setup();state.validation.rows[0].score=0.54;
  assert.equal(find(build()),0);
});
test('a trusted class match still requires a consistent brand and all color options',()=>{
  for(const text of ['另一家 AB-250 水杯 蓝色 350毫升','北风 AB-250 水杯 350毫升','北风 AB-250 水杯 红色 350毫升']){
    const {state,build}=setup([{...sku,titles:{'zh-Hans':text}}]);
    state.validation.rows[0].category='agree';
    assert.equal(build().validation.allowed,0);
  }
});
test('one failed sibling withholds the locale across the parent',()=>{
  const {state,build}=setup([sku,{...sku,sku_key:'sku-y',source_variant_id:'422',
    title:'Northwind AB-250 bottle blue 250 ml',titles:{'zh-Hans':'北风 AB-250 水杯 蓝色 250毫升'}}]);
  state.validation.rows.pop();
  const lookup=build();
  assert.equal(lookup.validation.sibling,1);
  assert.equal(find(lookup),0);
});
test('loss of the validator after lookup blocks the card, with no reuse',async()=>{
  for (const revoke of [s=>{s.validation=null},s=>{s.validation=structuredClone(s.validation)},s=>{s.time=50}]) {
    const {state,build}=setup();state.validation.expires_at=50;
    const previous=state.validation,lookup=build();
    assert.equal(find(lookup),1);
    const answer=await searchCatalogByName({query,market:'US'},{env:{},catalogProductEvidence:lookup,
      queryWithBudget:sql=>{
        revoke(state);
        return {rows:sql.includes('offer.sku_key')?[{...sku,source_table:'catalog_products',
          currency:'USD',evidence_market:'US',store_bound:true,price:10,semantic_bound:true,vector_only:true,
          availability:'in_stock',inventory_quantity:3,catalog_track:'internal_merchant',
          canonical_url:'https://panel.example/products/bottle?variant=411'}]:[]};
      }});
    assert.equal(answer.products.length,0);state.validation=previous;state.time=10;
    assert.equal(find(lookup),0);
  }
});

// Rounded local MiniLM scores for the synthetic challenges. Each case gets
// a fresh matching feed approval so stale digests cannot explain a refusal.
for (const [name,locale,text,score,reason,category='unknown'] of [
  ['wrong noun CN','zh-Hans','北风 AB-250 洗发水 蓝色 350毫升',0.378,'noun'],
  ['wrong noun TW','zh-Hant','北風 AB-250 洗髮精 藍色 350毫升',0.272,'noun'],
  ['wrong noun JA','ja','ノース AB-250 シャンプー 青色 350ml',0.397,'noun'],
  ['wrong noun KO','ko','노스 AB-250 샴푸 파란색 350ml',0.469,'noun'],
  ['other brand','zh-Hans','其他牌 AB-250 水杯 蓝色 350毫升',0.725,'brand'],
  ['missing color','zh-Hans','北风 AB-250 水杯 350毫升',0.725,'color'],
  ['partial palette','zh-Hans','北风 AB-250 水杯 蓝色 350毫升',0.709,'color'],
  ['detergent','ja','ノース AB-250 洗剤 青色 350ml',0.599,'noun','conflict'],
  ['shampoo bottle','ko','노스 AB-250 샴푸병 파란색 350ml',0.685,'noun','conflict'],
  ['drinking glass','zh-Hans','北风 AB-250 玻璃杯 蓝色 350毫升',0.626,'noun','conflict'],
]){
  test('freshly approved incorrect translation withheld for '+name,()=>{
    const title=name==='partial palette'?sku.title.replace('blue','blue and red'):sku.title;
    const {state,build}=setup([{...sku,title,titles:{[locale]:text}}]);
    Object.assign(state.validation.rows[0],{score,pass:score>=0.55,category});
    const result=build().validation;
    assert.equal(result.binding,0);
    assert.equal(result[reason],1);
    assert.equal(result.allowed,0);
  });
}
test('independent class evidence can resolve a low model score, and uncertainty withholds a high score',()=>{
  for(const [category,score,pass,expected] of [['agree',0.32,false,1],['unknown',0.85,false,0]]){
    const {state,build}=setup();
    Object.assign(state.validation.rows[0],{category,score,pass});
    assert.equal(find(build()),expected);
  }
});
