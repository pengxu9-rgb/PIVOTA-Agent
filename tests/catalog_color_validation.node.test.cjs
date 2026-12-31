'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateCatalogColors}=require('../src/services/catalogColorValidation');
const check=(title,native_title,locale)=>validateCatalogColors({title,native_title,locale});
for (const [locale,name,blue,red] of [
  ['zh-Hans','水杯','蓝色','红色'],
  ['zh-Hant','水杯','藍色','紅色'],
  ['ja','ボトル','青色','赤色'],
  ['ko','물병','파란색','빨간색'],
]) {
  const plain='Northwind AB-250 bottle';
  const one=plain+' blue 350 ml';
  const two=plain+' blue and red 350 ml';
  const variant=x=>'Northwind AB-250 '+name+' '+x+' 350ml';
  test(locale+' missing or conflicting color is withheld',()=>{
    assert.equal(check(one,variant(''),locale),false);
    assert.equal(check(one,variant(red),locale),false);
    assert.equal(check(one,variant(blue),locale),true);
  });
  test(locale+' all colors must survive both ways',()=>{
    assert.equal(check(two,variant(blue),locale),false);
    assert.equal(check(two,variant(red),locale),false);
    assert.equal(check(two,variant(red+' / '+blue),locale),true);
    assert.equal(check(one,variant(red+' / '+blue),locale),false);
    assert.equal(check(plain,variant(blue),locale),false);
  });
}
test('attached colors survive and long shades dominate shorter substrings',()=>{
  assert.equal(check('blue bottle','蓝色水杯','zh-Hans'),true);
  assert.equal(check('red pouch','粉紅色小袋','zh-Hant'),false);
  assert.equal(check('pink pouch','粉紅色小袋','zh-Hant'),true);
  assert.equal(check('gold','玫瑰金','zh-Hans'),false);
  assert.equal(check('Rose-gold','ローズゴールド','ja'),true);
  assert.equal(check('navy blue','네이비','ko'),true);
  assert.equal(check('blue','네이비','ko'),false);
});
test('negation and overridden shade are unsafe',()=>{
  assert.equal(check('blue','不含蓝色','zh-Hans'),false);
  assert.equal(check('blue','青色なし','ja'),false);
  assert.equal(check('white','흰색 제외','ko'),false);
  assert.equal(check('red','藍色或紅色','zh-Hant'),false);
  assert.equal(check('not green','绿色','zh-Hans'),false);
});
test('loanwords, concatenations and brands do not supply an option',()=>{
  assert.equal(check('infrared sensor','センサー','ja'),true);
  assert.equal(check('Bluetooth','블루투스','ko'),true);
  assert.equal(check('whiteboard','ホワイトボード','ja'),true);
  assert.equal(check('Blue AB-11 mug blue','ブルー AB-11 マグ','ja'),false);
  assert.equal(check('Blue AB-11 mug','ブルー AB-11 マグ','ja'),true);
  assert.equal(check('red sensor','infrared 传感器','zh-Hans'),false);
});
test('missing or invalid inputs fail closed',()=>{
  assert.equal(validateCatalogColors(),false);
  for(const x of [null,42,'',' ','a'.repeat(513),'blue\u200b']){
    assert.equal(check('blue',x,'ko'),false);
    assert.equal(check(x,'물병','ko'),false);
  }
  assert.equal(check('blue','青色','de'),false);
});
