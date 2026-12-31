'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createBrandValidator} = require('../src/services/catalogBrandValidation');

const scope = {merchant_id:'merchant-A',platform:'shopify',market:'US',currency:'USD',revision:'v1'};
const translations = [
  ['zh-Hans','北风','水杯 蓝色 350毫升'],
  ['zh-Hant','北風','水杯 藍色 350毫升'],
  ['ja','ノース','水筒 青色 350ml'],
  ['ko','노스','물병 파란색 350ml'],
];
const aliases = translations.map(([locale,alias])=>({locale,brand:'Northwind',alias}));
const row = {...scope, brand:'Northwind',title:'Northwind AB-250 bottle blue 350 ml'};
const valid = '北风 AB-250 水杯 蓝色 350毫升';
const registry = () => structuredClone({...scope,aliases});
const check = createBrandValidator(registry());

for (const [locale,name,product] of translations) {
  test('require a brand in the reviewed language '+locale,()=>{
    assert.ok(check(row,locale,name+' AB-250 '+product));
    assert.ok(check(row,locale,'Northwind AB-250 '+product));
    assert.ok(!check(row,locale,'Other AB-250 '+product));
    assert.ok(!check(row,locale,'AB-250 '+product));
    assert.ok(!check(row,locale,name+'House AB-250 '+product));
  });
}

test('withhold the reapproved wrong brand independently of matching product, size and variant',()=>{
  const bad = '其他牌 AB-250 水杯 蓝色 350毫升';
  assert.ok(!check({...row,titles:{'zh-Hans':bad}},'zh-Hans',bad));
  for (const title of ['北风牌 AB-250 水杯 蓝色 350毫升', '其他牌 '+valid, '北风 其他牌 AB-250 水杯 蓝色 350毫升',
    valid+' 北风',valid.replace('北风','北風'),valid.replace('北风','北\u200b风'),valid.replace('AB-250','AB-2500')]) {
    assert.ok(!check(row,'zh-Hans',title));
  }
});

test('cope with width and case variations without merging brand words',()=>{
  const validate=createBrandValidator({...scope,aliases:[{brand:'Wind House',locale:'ja',alias:'風 ハウス'}]});
  const product={...row,brand:'Wind House',title:'WIND House AB-250 bottle 350 ml'};
  assert.ok(validate(product,'ja','風　ハウス ＡＢ-２５０ 水筒 350ml'));
  assert.ok(!validate(product,'ja','風ハウス AB-250 水筒 350ml'));
  assert.ok(!validate(product,'ja','風 ハウス別 AB-250 水筒 350ml'));
});

test('require exact merchant, revision, platform, market, currency, and locale scope',()=>{
  for(const change of [{merchant_id:'merchant-B'},{revision:'v2'},{platform:'external_seed'},{market:'SG'},{currency:'CAD'},
    {brand:'Other'},{brand:null},{title:'NorthwindPro AB-250 bottle 350 ml'},{title:'Other AB-250 bottle 350 ml'}]){
    assert.equal(check({...row,...change},'zh-Hans',valid),false);
  }
  assert.ok(!check(row,'zh',valid));
  assert.ok(!check(row,'ko',valid));
  assert.ok(!createBrandValidator({...scope,aliases:[]})(row,'zh-Hans',valid));
  assert.ok(!createBrandValidator({...scope,aliases:[aliases[0]]})(row,'ko','Northwind AB-250 물병 350ml'));
});

test('preserve unbranded units and reject introduction of a registered brand or a new model',()=>{
  const item={...scope,title:'hand wash 150 ml',brand:null};
  assert.ok(check(item,'zh-Hans','洗手液 150毫升'));
  assert.ok(check({...scope,title:'desk controller · YT-3'},'ko','책상 조절기 · YT-3'));
  assert.ok(!check({...scope,title:'desk controller · YT-3'},'ko','책상 조절기 · YT-4'));
  for(const title of ['北风 洗手液 150毫升','洗手液 Northwind 150毫升','其他牌 AB-250 洗手液 150毫升']) {
    assert.ok(!check(item,'zh-Hans',title));
  }
});

test('refuse registry collisions with aliases, canonical spellings and duplicate locales',()=>{
  for(const entry of [
    {locale:'zh-Hans',brand:'Wind',alias:'北风'},
    {locale:'ko',brand:'Wind',alias:'Ｎorthwind'},
    {locale:'ko',brand:'Northwind',alias:'다른'},
    {locale:'ja',brand:'Other',alias:'ノース'},
    {locale:'ko',brand:'South',alias:''},
  ]) assert.throws(()=>createBrandValidator({...scope,aliases:[...aliases,entry]}),TypeError);
});

test('scope changes cannot be inherited, invoked or injected into the registry',()=>{
  const config=registry();
  const snapshot=createBrandValidator(config);
  config.aliases[0].alias='其他牌';
  config.merchant_id='merchant-B';
  assert.ok(snapshot(row,'zh-Hans',valid));
  assert.ok(!snapshot(row,'zh-Hans',valid.replace('北风','其他牌')));
  const invalid=registry();
  delete invalid.aliases[0].alias;
  let invoked=0;
  Object.defineProperty(invalid.aliases[0],'alias',{enumerable:true,get(){invoked++;return '北风';}});
  for(const malformed of [invalid,Object.create(registry()),{...registry(),active:false},{...registry(),aliases:new Array(1)}]){
    assert.throws(()=>createBrandValidator(malformed),TypeError);
  }
  assert.equal(invoked,0);
});

test('ambiguous brand prefixes cannot confirm a single brand',()=>{
  const validate=createBrandValidator({...scope,aliases:[...aliases,{locale:'zh-Hans',brand:'Other',alias:'北风 总店'}]});
  assert.ok(!validate(row,'zh-Hans','北风 总店 AB-250 水杯 350毫升'));
  assert.ok(!validate(row,'zh-Hans',valid+' Other'));
});
