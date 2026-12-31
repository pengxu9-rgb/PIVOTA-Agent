'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {pending,validationFor,freeze}=require('./helpers/skuReview.cjs');
const {createReviewedSkuLookup}=require('../src/services/catalogSkuPipeline');
const {searchCatalogByName,parseNameSearchQuery}=require('../src/services/catalogNameSearch');
const {preflight}=require('../scripts/check_catalog_sku_enrichment.cjs');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const source={merchant_id:'merchant-A',platform:'shopify',source_product_id:'550',product_key:'p-x',
  sku_key:'sku-x',source_variant_id:'411',title:'Northwind AB-250 bottle blue 350 ml',brand:'Northwind'};
const options={brand:'Northwind',model:'AB-250',product_type:'water bottle',purpose:'drinking water',color:'blue',volume_ml:'350'};
const labels={'zh-Hans':'北风 AB-250 水杯 蓝色 350毫升','zh-Hant':'北風 AB-250 水杯 藍色 350毫升',
  ko:'노스 AB-250 물병 파란색 350ml',ja:'ノース AB-250 水筒 青色 350ml'};
const query='水杯 蓝色 350毫升';
const find=lookup=>lookup(parseNameSearchQuery(query),{market:'US',currency:'USD'}).length;
function prepare(titles=labels) {
  const f=pending({records:[{...source,titles}],revision:'rev1'});
  const validation=validationFor(f);
  for(const row of validation.rows){
    row.pass=false;
    row.structured={class_confirmed:true,attributes:{...options},spans:[]};
  }
  const {merchant_id,platform,market,currency,revision,canonical_sha256,translations_sha256}=f.review.authority;
  const facts={merchant_id,platform,market,currency,revision,canonical_sha256,translations_sha256,
    active:true,valid_from:2,expires_at:50,purpose:'offline_sku_facts',facts_id:'catalog',
    review_id:f.review.review_id,validation_id:validation.validation_id,
    items:[{sku_key:source.sku_key,canonical_digest:validation.rows[0].canonical_digest,attributes:{...options}}]};
  const state={facts,validation,time:10};
  const build=(params={})=>createReviewedSkuLookup({...f,now:()=>state.time,readApproval:()=>freeze(f.review),
    readValidation:()=>freeze(state.validation),readSkuFacts:()=>freeze(state.facts),...params});
  return {f,state,build};
}

test('four scoped product and purpose agreements, no approval by title alone',()=>{
  const {build}=prepare();
  assert.throws(()=>build({readSkuFacts:undefined}),TypeError);
  const lookup=build();
  assert.equal(lookup.validation.allowed,4);
  assert.equal(find(lookup),1);
  const {build:unclear,state}=prepare();
  state.validation.rows[0].structured.class_confirmed=false;
  assert.equal(find(unclear()),0);
});
test('exact option agreement cannot lift a class conflict, failed brand, title or color',()=>{
  for(const text of ['北风 AB-250 水杯 350毫升','北风 AB-250 水杯 红色 350毫升','其他牌 AB-250 水杯 蓝色 350毫升']){
    assert.equal(prepare({'zh-Hans':text}).build().validation.allowed,0);
  }
  for(const patch of [{category:'conflict'},{native_title_sha256:'0'.repeat(64)},{canonical_digest:'0'.repeat(64)}]){
    const {state,build}=prepare();
    Object.assign(state.validation.rows[0],patch);
    assert.equal(find(build()),0);
  }
});
for(const key of ['product_type','model','brand','purpose','volume_ml','color']){
  test('missing or different '+key+' invalidates the structured match',()=>{
    for(const value of [null,'other']){
      const {state,build}=prepare();
      const a=state.validation.rows[0].structured.attributes;
      if(value===null)delete a[key];else a[key]=value;
      assert.throws(build,TypeError);
    }
  });
}
test('one locale cannot borrow a different variant, merchant, market or review',()=>{
  for(const patch of [{review_id:'other'},{validation_id:'other'},{facts_id:'validator'},
    {revision:'changed'},{platform:'other'},{merchant_id:'changed'},{market:'SG'},{currency:'CAD'},
    {canonical_sha256:'f'.repeat(64)},{translations_sha256:'e'.repeat(64)},{active:false},
    {expires_at:10},{valid_from:11},{purpose:'checkout'}]){
    const {state,build}=prepare();Object.assign(state.facts,patch);assert.throws(build,TypeError);
  }
});
test('unbound, incomplete, aliased or mutable evidence is rejected',()=>{
  for(const mutate of [a=>a.items.pop(),a=>a.items.push(a.items[0]),a=>{a.items[0].sku_key='sku-y'},
    a=>{a.items[0].canonical_digest='f'.repeat(64)},a=>{a.items[0].attributes.size='1'},
    a=>{a.items[0].attributes.volume_ml=350},a=>{a.items[0].attributes.purpose=''},
    a=>{a.items[0].attributes=new Proxy(a.items[0].attributes,{})},
    a=>Object.defineProperty(a.items[0].attributes,'model',{get(){return options.model}})]){
    const {state,build}=prepare();mutate(state.facts);assert.throws(build,TypeError);
  }
  const {build,state}=prepare();assert.throws(()=>build({readSkuFacts:()=>state.facts}),TypeError);
});
test('changed evidence during lookup retires this snapshot permanently',async()=>{
  for(const change of [s=>{s.time=50},s=>{s.facts=null},s=>{s.facts=freeze(structuredClone(s.facts))}]){
    const {state,build}=prepare();
    const original=state.facts,lookup=build();
    assert.equal(find(lookup),1);
    let called=false;
    const out=await searchCatalogByName({query,market:'US'},{env:{},catalogProductEvidence:lookup,
      queryWithBudget:sql=>{
        called=true;change(state);
        return {rows:sql.includes('offer.sku_key')?[{...source,source_table:'catalog_products',currency:'USD',
          evidence_market:'US',store_bound:true,price:10,semantic_bound:true,vector_only:true,availability:'in_stock',
          inventory_quantity:3,catalog_track:'internal_merchant',canonical_url:'https://panel.example/products/bottle?variant=411'}]:[]};
      }});
    assert(called);assert.equal(out.products.length,0);
    state.facts=original;state.time=10;assert.equal(find(lookup),0);
  }
});
test('five-file aggregate preflight requires the correct fifth input',t=>{
  const {f,state}=prepare();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sku-structured-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const paths=[f.review,f.canonical,f.translations,state.validation,state.facts].map((obj,i)=>{
    const file=path.join(dir,i+'.json');fs.writeFileSync(file,JSON.stringify(obj));return file;
  });
  const result=preflight(paths,()=>10);
  assert.equal(result.validation.allowed,4);assert(!JSON.stringify(result).includes('AB-250'));
  assert.throws(()=>preflight(paths.slice(0,4),()=>10));
  assert.throws(()=>preflight([...paths.slice(0,4),paths[0]],()=>10));
});
test('separately approved localized bottle cards must retain the original exact offer',async()=>{
  for(const native of Object.values(labels)) {
    // Build each locale separately. Simplified and Traditional queries can
    // use identical characters and must still select the same exact unit.
    const locale=Object.keys(labels).find(k=>labels[k]===native);
    const lookup=prepare({[locale]:native}).build();
    const titleQuery=native.split(' ').slice(2).join(' ');
    for(const variant of ['411','522']){
      const result=await searchCatalogByName({query:titleQuery,market:'US'},{env:{},catalogProductEvidence:lookup,
        queryWithBudget:sql=>({rows:sql.includes("'catalog_products'::text AS source_table")?[{
          ...source,source_table:'catalog_products',currency:'USD',evidence_market:'US',store_bound:true,
          price:10,semantic_bound:true,vector_only:true,availability:'in_stock',inventory_quantity:3,
          catalog_track:'internal_merchant',canonical_url:'https://panel.example/products/bottle?variant='+variant}]:[]})});
      assert.equal(result.products.length,variant==='411'?1:0,locale);
      if(variant==='411') {
        const card=result.products[0];
        assert.equal(card.source_variant_id,'411');
        assert.equal(card.match_method,'localized_sku');
        assert.equal(card.informational_only,true);
        assert(!card.checkout_enabled && !card.selection_ref);
      }
    }
  }
});
