'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {validateCatalogColors} = require('../src/services/catalogColorValidation');
const {validateStructuredColors: check} = require('../src/services/catalogStructuredColors');

function input(locale='ja',translated='玄米'){
  return {
    title:'Northwind AB-51 rice brown 2 kg',
    native_title:'Northwind AB-51 '+translated+' 2kg',
    locale,
    attributes:{product_type:'rice',grain:'brown',weight_kg:'2'},
    spans:[{field:'grain',source:'brown',translated}],
  };
}
const row = input();
const span = row.spans[0];

for(const [locale,grain,blue,red,negated] of [
  ['zh-Hans','糙米','蓝色','红色','不含 糙米'],
  ['zh-Hant','糙米','藍色','紅色','沒有 糙米'],
  ['ja','玄米','青色','赤色','玄米 なし'],
  ['ko','현미','파란색','빨간색','현미 제외'],
]){
  const item = input(locale,grain);
  test(locale+' only a reviewed non-color option resolves the disagreement',()=>{
    assert.equal(validateCatalogColors(item),false);
    assert.equal(check({...item,spans:[]}),false);
    assert.equal(check(item),true);
    for(const text of ['',grain+grain,grain+' '+grain,'x'+grain,negated]){
      assert.equal(check({...item,native_title:item.native_title.replace(grain,text)}),false,text);
    }
  });
  test(locale+' every remaining color must agree on both sides',()=>{
    const trial = (source,target,attributes=item.attributes)=>check({...item,attributes,
      title:item.title+' '+source,native_title:item.native_title+' '+target});
    assert.equal(trial('blue',blue,{...item.attributes,color:'blue'}),true);
    assert.equal(trial('red blue',blue+' / '+red),true);
    assert.equal(trial('blue',red),false);
    assert.equal(trial('red blue',red),false);
    assert.equal(trial('blue',blue+' '+red),false);
    assert.equal(trial('not blue',blue),false);
    assert.equal(check({...item,native_title:item.native_title+' '+red}),false);
    assert.equal(check({...item,title:item.title+' blue'}),false);
  });
  test(locale+' an explicit translated color cannot be masked as a grain',()=>{
    for(const translated of [red,blue,grain+red,blue+grain,grain+red+grain]){
      assert.equal(check(input(locale,translated)),false);
    }
  });
}

test('color-bearing loanwords inside a larger span cannot be hidden',()=>{
  for(const [locale,translated] of [
    ['ko','현미빨간색'],['ko','현미화이트혼합'],['ja','米ブルーライス'],['ja','レッドライス'],
    ['zh-Hans','糙米红色'],['zh-Hant','藍色糙米'],['ko','가'.repeat(17)],
  ])assert.equal(check(input(locale,translated)),false,translated);
});

test('a single ambiguous root in a complete non-color option is preserved',()=>{
  for(const [locale,translated] of [['zh-Hans','白米'],['zh-Hant','白米'],['ja','白米'],['ko','백미']]){
    const item=input(locale,translated);
    assert.equal(check({...item,title:item.title.replace('brown','white'),
      attributes:{...item.attributes,grain:'white'},spans:[{...item.spans[0],source:'white'}]}),true);
  }
});

test('same word in another structured field is ambiguous',()=>{
  for(const [field,value] of Object.entries({
    color:'brown',shade:'brown',colour:'brown',frame:'brown frame',
    finish:'dark-brown',pattern:'brown_stripes',material:'brown leather',
  })){
    assert.equal(check({...row,attributes:{...row.attributes,[field]:value}}),false,field);
  }
});

test('declared color missing in both titles, incomplete or conflicting is unsafe',()=>{
  for(const [field,value] of [['color','red'],['shade','red'],['color','red and blue'],['cap_colour','pink']]){
    assert.equal(check({...row,attributes:{...row.attributes,[field]:value}}),false);
  }
  const both = {...row,title:row.title+' blue red',native_title:row.native_title+' 青色 赤色'};
  assert.equal(check({...both,attributes:{...row.attributes,color:'blue'}}),false);
  assert.equal(check({...both,attributes:{...row.attributes,color:'blue red'}}),true);
});

test('a declared non-color option cannot swallow a multiword color or another option',()=>{
  for(const source of ['brown blue','cool white','rose gold']){
    assert.equal(check({...row,title:row.title.replace('brown',source),
      attributes:{...row.attributes,grain:source},spans:[{...span,source}]}),false,source);
  }
  assert.equal(check({...row,title:row.title.replace('brown','cool white'),
    attributes:{...row.attributes,grain:'white'},spans:[{...span,source:'white'}]}),false);
});

test('a reviewed option unrelated to the palette still preserves all colors',()=>{
  const wheat = {...row,title:'Northwind AB-51 noodles whole wheat 2 kg',
    native_title:'Northwind AB-51 麺 全粒粉 2kg',
    attributes:{product_type:'noodles',grain:'whole wheat'},
    spans:[{field:'grain',source:'whole wheat',translated:'全粒粉'}]};
  assert.equal(check(wheat),true);
  assert.equal(check({...wheat,native_title:wheat.native_title+' 青色'}),false);
});

test('source occurrence must be unique, exact, positive and separate from the brand',()=>{
  for(const value of ['','Brown','browner','brown-red','brown / brown','brown ＢＲＯＷＮ',
    'brown Brown','not brown','without brown','non-brown','brown\u200b']){
    assert.equal(check({...row,title:row.title.replace('brown',value)}),false,value);
  }
  assert.equal(check({...row,title:'brown AB-51 rice 2 kg'}),false);
  assert.equal(check({...row,native_title:'玄米 AB-51 米 2 kg'}),false);
});

test('an independent option binding may not drift or change dimension',()=>{
  for(const field of ['color','shade','product_type','finish','brand','pattern','arbitrary']){
    assert.equal(check({...row,attributes:{[field]:'brown'},spans:[{...span,field}]}),false,field);
  }
  assert.equal(check({...row,attributes:{...row.attributes,grain:'white'}}),false);
  assert.equal(check({...row,spans:[{...span,source:'brow'}]}),false);
  assert.equal(check({...row,spans:[{...span,translated:'玄'}]}),false);
  assert.equal(check({...row,spans:[{...span,translated:'玄米 2kg'}]}),false);
  assert.equal(check({...row,locale:'ko'}),false);
});

test('ordinary color options keep the original bilingual veto',()=>{
  const blue = {...row,title:'Northwind AB-51 bottle blue',
    native_title:'Northwind AB-51 ボトル 青色',attributes:{product_type:'bottle',color:'blue'},spans:[]};
  assert.equal(check(blue),true);
  assert.equal(check({...blue,title:'Northwind AB-51 bottle',native_title:'Northwind AB-51 ボトル'}),false);
  assert.equal(check({...blue,native_title:blue.native_title+' 赤色'}),false);
  assert.equal(check({...blue,native_title:blue.native_title+'なし'}),false);
});

test('malformed, missing or duplicate spans cannot authorize masking',()=>{
  for(const data of [null,{},undefined,{...row,attributes:null},{...row,locale:'en'},
    {...row,title:'x'.repeat(513)},{...row,native_title:'玄米\u200b'}])assert.equal(check(data),false);
  for(const spans of [null,undefined,'',{},[null],[{}],[span,span],new Array(1)]){
    assert.equal(check({...row,spans}),false);
  }
});
