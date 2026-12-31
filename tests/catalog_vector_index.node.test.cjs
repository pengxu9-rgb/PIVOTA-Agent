'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const {createCatalogVectorIndex:build}=require('../src/services/catalogVectorIndex');
const scope={market:'US',currency:'USD',limit:2};
const good=()=>({market:'US',currency:'USD',revision:'encoder1',dimensions:2,
  keys:['b','a','c'],vectors:new Float32Array([0,1,0,1,1,0]),
  encode:()=>({revision:'encoder1',vector:new Float32Array([0,1])})});
test('cosine rank is deterministic, bounded and immutable',()=>{
  const spec=good(),query=build(spec);
  spec.keys[1]='spoof';spec.vectors.fill(0);
  assert.deepEqual(query('camera',scope),[{product_key:'a',score:1},{product_key:'b',score:1}]);
  assert.equal(query('camera',{...scope,limit:1}).length,1);
});
test('invalid scopes are refused before encoding',()=>{
  let n=0;
  const query=build({...good(),encode:()=>n++});
  for (const arg of [{market:'CA'},{currency:'SGD'},{limit:0},{limit:21},{limit:1.5}])
    assert.deepEqual(query('camera',{...scope,...arg}),[]);
  assert.equal(n,0);
});
test('invalid index evidence fails closed',()=>{
  for(const o of [{keys:['a','a','b']},{keys:['a','b','?']},{dimensions:100},{revision:''},
    {vectors:new Float32Array([0,NaN,1,0,0,1])},{vectors:new Float32Array(6)}])
    assert.throws(()=>build({...good(),...o}));
});
test('refuse changed model, nonfinite, nonunit and missing query embeddings',()=>{
  for (const o of [{revision:'2'},{vector:[]},{vector:new Float32Array([1,1])},{vector:new Float32Array([NaN,0])}])
    assert.deepEqual(build({...good(),encode:()=>({...good().encode(),...o})})('cup',scope),[]);
  assert.deepEqual(build({...good(), encode:()=>{throw Error()}})('cup',scope),[]);
});
