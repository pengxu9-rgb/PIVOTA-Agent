'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canonicalDigest, feedDigest, enrichCatalogSkus: enrich } = require('../src/services/catalogSkuEnrichment');
const { createCatalogProductEvidence } = require('../src/services/catalogProductEvidence');
const { parseNameSearchQuery } = require('../src/services/catalogNameSearch');

const scope = {platform:'shopify',market:'US',currency:'USD',merchant_id:'seller_A',revision:'winter-3'};
const source = { ...scope,product_key:'p',source_product_id:'1',sku_key:'s',source_variant_id:'411' };
const titles = {
  'zh-Hans':'北风 AB-250 水杯 蓝色 350毫升',
  'zh-Hant':'北風 AB-250 水杯 藍色 350毫升',
  ja:'ノース AB-250 水筒 青色 350ml',
  ko:'노스 AB-250 물병 파란색 350ml',
};
const locales = Object.keys(titles);

// Only the fixture generator issues pins. Most controls change the input
// AFTER issuance. The fixture re-pins malformed joins separately to ensure
// a manifest with inconsistent rows cannot pass on its digest alone.
function issue(canonical,translations) {
  return {
    authority:{...scope,locales:[...locales],enabled:true,valid_from:100,expires_at:200,
      canonical_sha256:feedDigest(canonical),translations_sha256:feedDigest(translations)},
    canonical,translations,now:150,
  };
}
function build() {
  const item = {...source,title:'Northwind AB-250 bottle blue 350 ml',brand:'Northwind'};
  return issue([item],locales.map(locale=>({...source,canonical_digest:canonicalDigest(item),
    locale,native_title:titles[locale]})));
}
function denied(fn) {
  assert.throws(fn, e => e instanceof TypeError && e.message.startsWith('catalog enrichment: '));
}

test('fully bound records work with the existing multilingual reader',()=>{
  const result = enrich(build());
  assert.deepEqual(result.stats,{canonical:1,enriched:1,untranslated:0,translations:4,
    byLocale:{'zh-Hans':1,'zh-Hant':1,ja:1,ko:1}});
  const lookup = createCatalogProductEvidence(result);
  for (const query of Object.values(titles)) {
    const [entry] = lookup(parseNameSearchQuery(query),scope);
    assert.equal(entry.native_title,query);
    assert.equal(entry.source_variant_id,'411');
    assert.equal(entry.sku_key,'s');
    assert.equal(entry.revision,scope.revision);
    assert.equal(entry.price,undefined);
  }
});
test('stable across property and record order, with immutable, isolated outputs',()=>{
  const input = build();
  const first = enrich(input);
  input.translations.reverse();
  input.canonical[0] = Object.fromEntries(Object.entries(input.canonical[0]).reverse());
  assert.deepEqual(enrich(input),first);
  input.translations[0].native_title='다른 물건';
  input.canonical[0].brand='Changed';
  assert.deepEqual(first.records[0].titles,titles);
  assert.equal(first.records[0].brand,'Northwind');
  assert.throws(()=>{first.records[0].titles.ko='다른 물건';},TypeError);
  assert.ok([first,first.stats,first.stats.byLocale,first.records,first.records[0]].every(Object.isFrozen));
});
test('an unbranded canonical record survives JSON round trip',()=>{
  const {canonical,translations} = build();
  canonical[0].brand=undefined;
  for (const tr of translations) tr.canonical_digest=canonicalDigest(canonical[0]);
  const packet=issue(canonical,translations);
  assert.deepEqual(enrich(JSON.parse(JSON.stringify(packet))),enrich(packet));
});
test('explicitly approved whole-parent partial coverage leaves other products unindexed',()=>{
  const {canonical,translations} = build();
  const other={...canonical[0],product_key:'p2',source_product_id:'2',sku_key:'s2',source_variant_id:'412'};
  const result=enrich(issue([...canonical,other],translations.slice(0,2)));
  assert.deepEqual(result.records.map(r=>r.sku_key),['s']);
  assert.equal(result.stats.untranslated,1);
  assert.equal(result.stats.byLocale.ko,0);
  assert.deepEqual(enrich(issue(canonical,[])).records,[]);
});
test('expiry is exclusive and issue time is inclusive',()=>{
  const input=build();
  assert.equal(enrich({...input,now:100}).records.length,1);
  for(const now of [undefined,null,99,200,201,Infinity,NaN,'150',110.5]) denied(()=>enrich({...input,now}));
});
test('missing, revoked, widened and malformed authority fails closed',()=>{
  const input=build();
  for(const patch of [{enabled:'true'},{enabled:false},{valid_from:152},{expires_at:100},
    {merchant_id:'seller_B'},{market:'CA'},{currency:'CAD'},{revision:'old'},{platform:'other'},
    {locales:[]},{locales:['ja','ja']},{locales:['ja']},{locales:['en']},{locales:['__proto__']},
    {canonical_sha256:null},{translations_sha256:'0'.repeat(64)},{extra:true}]) {
    denied(()=>enrich({...input,authority:{...input.authority,...patch}}));
  }
  for (const key of Object.keys(input.authority)) {
    const packet=build();
    delete packet.authority[key];
    denied(()=>enrich(packet));
  }
  denied(()=>enrich({...input,authority:null}));
});
test('dropping or changing any approved title invalidates the whole batch',()=>{
  const input=build();
  denied(()=>enrich({...input,translations:input.translations.slice(1)}));
  input.translations[0].native_title='北风 AB-250 水杯 红色 350毫升';
  denied(()=>enrich(input));
  input.authority.translations_sha256=feedDigest(input.translations);
  input.canonical[0].title='Northwind AB-250 bottle red 350 ml';
  denied(()=>enrich(input));
  denied(()=>enrich(issue(input.canonical,input.translations)));
});
for(const [key,value] of Object.entries({...scope,sku_key:'s',product_key:'p',source_product_id:'1',
  source_variant_id:'411',canonical_digest:'x'})){
  test('a reviewed manifest cannot override a mismatched '+key,()=>{
    const {canonical,translations} = build();
    const other = {market:'SG',currency:'SGD',source_variant_id:'511',canonical_digest:'a'.repeat(64)};
    translations[0][key]=other[key]||value+'2';
    denied(()=>enrich(issue(canonical,translations)));
  });
}
test('cannot attach a sibling title by swapping the SKU identifier',()=>{
  const {canonical,translations}=build();
  const other={...canonical[0],sku_key:'s2',source_variant_id:'412',title:'Northwind AB-250 bottle red 350 ml'};
  const sibling=translations.map(t=>({...t,sku_key:'s2',source_variant_id:'412',
    canonical_digest:canonicalDigest(other),native_title:t.native_title+' x'}));
  assert.equal(enrich(issue([...canonical,other],[...translations,...sibling])).records.length,2);
  for (const tr of [translations, [...translations,...sibling.slice(1)], [...translations.slice(1), ...sibling.slice(0,3)]]) {
    denied(()=>enrich(issue([...canonical,other],tr)));
  }
  sibling[0].canonical_digest=translations[0].canonical_digest;
  denied(()=>enrich(issue([...canonical,other],[...translations,...sibling])));
});
test('ambiguous seller parent and variant identities fail independent of arrival order',()=>{
  const {canonical}=build();
  const other={...canonical[0],product_key:'p2',source_product_id:'2',sku_key:'s2',source_variant_id:'412'};
  for (const key of ['product_key','source_product_id','sku_key','source_variant_id']) {
    const duplicate={...other,[key]:canonical[0][key]};
    denied(()=>enrich(issue([...canonical,duplicate],[])));
    denied(()=>enrich(issue([duplicate,...canonical],[])));
  }
});
test('same-language duplicates and normalized title collisions cannot manufacture unique hits',()=>{
  const {canonical,translations}=build();
  denied(()=>enrich(issue(canonical,[translations[0],translations[0]])));
  const other={...canonical[0],sku_key:'s2',source_variant_id:'412'};
  const second={...translations[0],sku_key:'s2',source_variant_id:'412',canonical_digest:canonicalDigest(other),
    native_title:titles['zh-Hans'].replace('350','３５０')};
  denied(()=>enrich(issue([...canonical,other],[translations[0],second])));
});
test('source format and locale checks reject invalid scripts, IDs, control characters and negated options',()=>{
  const {canonical,translations}=build();
  for(const patch of [{sku_key:'s::canonical'},{source_variant_id:'0'},{source_variant_id:411},
    {source_variant_id:'0411'},{source_variant_id:'gid://shopify/ProductVariant/411'},
    {title:'商品'},{title:'abc\u200d'}, {brand:' '}, {price:1}, {stock:true}, {buyer_email:'sample'}]) {
    denied(()=>canonicalDigest({...canonical[0],...patch}));
  }
  for(const patch of [{locale:'ko'},{locale:'zh'},{locale:'en'},{locale:'ja',native_title:'물병'},
    {native_title:'ノース 水筒'},{native_title:'水杯 不含 蓝色 350毫升'},{native_title:'水杯不含蓝色 350毫升'},
    {native_title:'水杯\u200b 蓝色'},{native_title:'水杯'.repeat(257)},{price:1}]) {
    denied(()=>feedDigest([{...translations[0],...patch}]));
  }
});
test('invalid input never invokes user accessors or echoes data in diagnostics',()=>{
  const input=build();
  let calls=0;
  const trap=()=>{calls++;return 'secret-marker';};
  for(const target of [input.authority,input.canonical[0],input.translations[0]]) {
    const key=Object.keys(target)[0];
    const value=target[key];
    Object.defineProperty(target,key,{get:trap,configurable:true});
    denied(()=>enrich(input));
    Object.defineProperty(target,key,{value,configurable:true});
  }
  denied(()=>enrich(Object.create(input)));
  denied(()=>enrich({...input,canonical:new Array(1)}));
  denied(()=>enrich({...input,authority:new Proxy(input.authority,{get:trap})}));
  assert.equal(calls,0);
  input.canonical[0].title='secret-marker';
  assert.throws(()=>enrich(input),e=>e instanceof TypeError && !e.message.includes('secret-marker'));
});
