'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {getReviewedSkuLookup:get}=require('../src/services/reviewedSkuFeed');
const {approvedStore,approvedListing}=require('../src/services/catalogSkuPipeline');
const {parseNameSearchQuery,searchCatalogByName}=require('../src/services/catalogNameSearch');
const {pack}=require('../scripts/package_reviewed_sku_fixture.cjs');
const {setup,record,query,host}=require('./helpers/reviewedSearch.cjs');
const search=fn=>fn(parseNameSearchQuery(query),{market:'US',currency:'USD'});
test('empty, incomplete, unknown or invalid configuration cannot supply a lookup',t=>{
  const {env}=setup(t);
  assert.equal(get({}),undefined);
  for(const key of Object.keys(env)){
    for (const v of [undefined,'wrong','',null,{}]) assert.equal(get({...env,[key]:v}),undefined);
  }
});
test('scoped approved search bundle builds once and keeps the exact listing',t=>{
  const {env,packet}=setup(t);
  const lookup=get(env);
  assert.equal(lookup.validation.allowed,1);
  assert.equal(get(env),lookup);
  const [entry]=search(lookup);
  assert.equal(approvedStore(entry),host);
  const canonical_url=packet.payload.review.listings[0].canonical_url;
  assert(approvedListing(entry,{canonical_url,product_url:canonical_url,store_bound:true}));
  assert(!approvedListing(entry,{canonical_url,product_url:canonical_url+'0',store_bound:true}));
  assert.deepEqual(lookup(parseNameSearchQuery(query),{market:'CA',currency:'CAD'}),[]);
});
for(const [label,op] of Object.entries({
  'feed version':p=>{p.version='other'},
  'offline fixture':p=>{p.version='p0-86-fixture-v1'},
  'future start':p=>{p.issued_at+=30000},
  'expired envelope':p=>{p.expires_at=Date.now()},
  'offline review':p=>{p.payload.review.purpose='offline_catalog_evaluation'},
  'offline validator':p=>{p.payload.validation.purpose='offline_translation_validation'},
  'offline facts':p=>{p.payload.facts.purpose='offline_sku_facts'},
  'revoked review':p=>{p.payload.review.active=false},
  'expired review':p=>{p.payload.review.authority.expires_at=Date.now()},
  'expired validator':p=>{p.payload.validation.expires_at=Date.now()},
  'expired facts':p=>{p.payload.facts.expires_at=Date.now()},
  'stale SKU':p=>{p.payload.canonical[0].source_variant_id='422'},
  'changed localization':p=>{p.payload.translations[0].native_title+=' 冰'},
  'mismatched market':p=>{p.payload.facts.market='SG'},
  'unrecognized payload':p=>{p.payload.override=true},
  'no validation':p=>{delete p.payload.validation},
  'test host':p=>{p.payload.review.store_host='panel.example';p.payload.review.listings[0].canonical_url='https://panel.example/products/bottle?variant=411'},
})){
  test(label+' fails closed even with matching file digest',t=>{
    const {packet,env,write}=setup(t);op(packet);write();
    assert.equal(get(env),undefined);
  });
}
test('reject invalid bytes, duplicate keys, symlinks, directories and oversized files',t=>{
  const {env,file,write,packet}=setup(t);
  for(const blob of ['{','',Buffer.from([0xff]),'{"version":"old",'+JSON.stringify(packet).slice(1)]){
    write(blob);assert.equal(get(env),undefined);
  }
  write();fs.symlinkSync(file,file+'.link');
  for(const p of [file+'.link',path.dirname(file)])assert.equal(get({...env,MERCHPAZ_REVIEWED_SKU_FILE:p}),undefined);
  fs.truncateSync(file,64*1024*1024+1);assert.equal(get(env),undefined);
});
for(const [label,op] of Object.entries({
  removed:({file})=>fs.unlinkSync(file),
  replaced:({file})=>{fs.copyFileSync(file,file+'.next');fs.renameSync(file+'.next',file);},
  edited:({file})=>fs.appendFileSync(file,' '),
  disabled:({env})=>{delete env.MERCHPAZ_REVIEWED_SKU_MODE;},
  repinned:({env})=>{env.MERCHPAZ_REVIEWED_SKU_SHA256='f'.repeat(64);},
  expired:({packet,t})=>t.mock.method(Date,'now',()=>packet.expires_at),
})){
  test(label+' after selection retires old entries and cached lookup',t=>{
    const state=setup(t),fn=get(state.env);
    const [entry]=search(fn);
    assert(approvedStore(entry));op({...state,t});
    assert.equal(approvedStore(entry),null);
    assert.deepEqual(search(fn),[]);
    assert.equal(get(state.env),undefined);
  });
}
test('in-flight withdrawal withholds the card and a new approval needs a fresh lookup',async t=>{
  const {env,file,packet,write}=setup(t);
  const lookup=get(env);
  assert.equal(search(lookup).length,1);
  let called=false;
  const result=await searchCatalogByName({query,market:'US'},{env:{},catalogProductEvidence:lookup,
    queryWithBudget:async sql=>{
      if(!called){fs.unlinkSync(file);called=true;}
      return {rows:sql.includes('offer.sku_key')?[{...record,source_table:'catalog_products',currency:'USD',
        evidence_market:'US',store_bound:true,price:10,semantic_bound:true,vector_only:true,availability:'in_stock',
        inventory_quantity:3,catalog_track:'internal_merchant',canonical_url:packet.payload.review.listings[0].canonical_url}]:[]};
    }});
  assert(called);assert.equal(result.products.length,0);
  packet.expires_at-=100;write();
  assert.equal(search(get(env)).length,1);
  assert.deepEqual(search(lookup),[]);
});
test('offline packager rejects unpinned input without writing a file',t=>{
  const {file}=setup(t);
  const dir=path.dirname(file);
  fs.writeFileSync(path.join(dir,'full-review.json'),'{}');
  assert.throws(()=>pack(dir,file+'.other'));
  assert(!fs.existsSync(file+'.other'));
});
test('unconfirmed class with a high score stays offline',t=>{
  const {env,packet,write}=setup(t);
  Object.assign(packet.payload.validation.rows[0],{category:'unknown',score:1,pass:true});
  write();assert.deepEqual(search(get(env)),[]);
});
test('approved class cannot override a mismatched translated title, alias or variant',t=>{
  const {env,packet,write}=setup(t);
  const row=packet.payload.validation.rows[0];
  const present=row.native_title_sha256;
  row.native_title_sha256='a'.repeat(64);write();assert.deepEqual(search(get(env)),[]);
  row.native_title_sha256=present;
  packet.payload.validation.aliases[0].alias='其他牌';write();assert.deepEqual(search(get(env)),[]);
  packet.payload.review.listings[0].canonical_url='https://'+host+'/products/bottle?variant=422';
  write();assert.equal(get(env),undefined);
});
test('fixture mode cannot opt a non-test process into a synthetic lookup',t=>{
  const {env,packet,write}=setup(t);
  env.MERCHPAZ_REVIEWED_SKU_MODE='fixture-v1';
  env.NODE_ENV='test';
  packet.version='p0-86-fixture-v1';
  write();
  // Even a re-pinned packet with the test format cannot replace the archived fixture.
  assert.equal(get(env),undefined);
});
