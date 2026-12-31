'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyVariantEvidence } = require('../src/services/catalogVariantEvidence');

function spec(native_title='赤色 ボトル 350ミリリットル', title='Red bottle 350 ml', query=native_title) {
  const id = {merchant_id:'northwind',product_key:'p',sku_key:'s1',platform:'shopify',
    source_product_id:'42',source_variant_id:'411',title};
  const evidence = {...id,locale:'ja',native_title,currency:'USD',market:'US'};
  const row = {...id,source_table:'catalog_products',catalog_track:'internal_merchant',
    _semantic_bound:true,price:9,inventory_quantity:5,availability:'in_stock',currency:'USD'};
  return {query,row,evidence,market:'US',currency:'USD'};
}
for (const [lang,native,en,query] of [
  ['ja','赤色 ボトル 350ミリリットル','red bottle 350ml','ボトルの赤色 350ミリリットル'],
  ['zh-Hans','蓝色 保温杯 0.5升','blue travel mug 0.5 L','保温杯 蓝色 0.5升'],
  ['zh-Hant','充電線 USB-C 2公尺','charging cable USB-C 2m'],
  ['ko','연필 세트 12개입','pencils 12-pack'],
]) {
  test('exact SKU-bound option facts for '+lang,()=>{
    const args=spec(native,en,query);
    args.evidence.locale=lang;
    assert.equal(verifyVariantEvidence(args),true);
  });
}

test('brand plus atomic model may precede native options, without licensing an unrequested option',()=>{
  const args=spec('ノース NW-427 赤色 ボトル 350ml','North NW-427 red bottle 350 ml');
  args.row.brand=args.evidence.brand='North';
  for (const q of ['赤色 ボトル 350ml','North NW-427 赤色 ボトル 350ml',args.query]) {
    assert.equal(verifyVariantEvidence({...args,query:q}),true,q);
  }
  for (const q of ['ボトル 350ml','赤色 ボトル','North NW-42 赤色 ボトル 350ml',
    'NW-427 赤色 ボトル 350ml 2個入り','別のブランド NW-427 赤色 ボトル 350ml']) {
    assert.equal(verifyVariantEvidence({...args,query:q}),false,q);
  }
});

for(const [description,native,en,query] of [
  ['decimal size','ボトル 0.5L','bottle 5L'],
  ['pack count','블랙 3개입','black 4-pack'],
  ['pack vs weight','블랙 3개입','black 3g'],
  ['standalone color','赤色 ボトル 350ml','blue bottle 350 ml'],
  ['attached color','红色水杯 350毫升','blue mug 350 ml'],
  ['opposite compatibility','充電器 USB-C 45W','USB-A charger 45W'],
  ['mismatched plug','EU 插頭 220V','US plug 220V'],
  ['new region silently added','插頭 220V','US plug 220V'],
  ['model differs','노스 A35X 카트리지 5개입','North A35 cartridges 5-pack'],
  ['model detached','노스 A35X 카트리지 5개입','North A35 X cartridges 5-pack'],
  ['measurement swapped','20cm 30mm','20mm 30cm'],
  ['quantity change','水杯 2件装 350毫升','cups 2-pack 350 ml','水杯 5件装 350毫升'],
  ['unrequested extra option','手帳 黒 180枚','black journal 180 sheets','手帳 180枚'],
  ['ambiguous option-only title','백팩','backpack'],
  ['alternate quantity added','ボトル 350ml','bottle 350ml or 500ml'],
  ['unasked accessory','充電器 ホルダー 30W','charger holder 30W','充電器 30W'],
]) {
  test('refuse '+description,()=>assert.equal(verifyVariantEvidence(spec(native,en,query)),false));
}

test('withhold stale or unbound offers regardless of title agreement',()=>{
  const args=spec();
  for(const patch of [
    {_semantic_bound:false},{_variant_conflict:true},{source_table:'external_product_seeds'},
    {catalog_track:'external_referral'},{source_variant_id:null},{source_variant_id:'522'},
    {source_product_id:'44'},{product_key:'sibling'},{sku_key:'s2'},{merchant_id:'other'},
    {platform:'external_seed'},{price:0},{price:NaN},{inventory_quantity:0},
    {inventory_quantity:null},{availability:'unknown'},{currency:'CAD'},{title:'Other 350 ml'},
  ]) assert.equal(verifyVariantEvidence({...args,row:{...args.row,...patch}}),false,JSON.stringify(patch));
  for(const patch of [{market:'AU'},{currency:'EUR'},{native_title:'\u200b'+args.query},
    {merchant_id:null},{brand:'other'},{native_title:null}])
    assert.equal(verifyVariantEvidence({...args,evidence:{...args.evidence,...patch}}),false);
});

test('private model hidden by parser needs independent match and one identical source model',()=>{
  for(const brand of ['North','ノース']) {
    const args = spec('ノース NW-427 赤色 ボトル 350ml','North NW-427 red bottle 350 ml',brand+' 赤色 ボトル 350ml');
    args.row.brand=args.evidence.brand='North';
    assert.equal(verifyVariantEvidence(args),false);
    assert.equal(verifyVariantEvidence({...args,modelVerified:1}),false);
    assert.equal(verifyVariantEvidence({...args,modelVerified:true}),true);
    assert.equal(verifyVariantEvidence({...args,modelVerified:true,query:brand+' 赤色 ボトル 250ml'}),false);
    args.evidence.native_title=args.evidence.native_title.replace('NW-427','NW-428');
    assert.equal(verifyVariantEvidence({...args,modelVerified:true}),false);
  }
});
