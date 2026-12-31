'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchCatalogByName } = require('../src/services/catalogNameSearch');
const { semanticCandidates, semanticScore, bestSemantic } = require('../src/services/catalogSemanticCandidates');

const example = {
  source_table:'catalog_products', title:'Thermal mug 350 ml', merchant_id:'merch_real', product_key:'p1',
  source_product_id:'native_product', source_variant_id:'411', platform:'shopify',
  canonical_url:'https://example.com/products/mug?variant=411', catalog_track:'internal_merchant',
  currency:'USD', price:9, availability:'in_stock', inventory_quantity:4, vector_only:true, semantic_bound:true,
};
const request = {query:'保温杯 350毫升', market:'US', page_size:10};
const candidate = {product_key:'p1',score:0.91};
async function read({args=request, rows=[example], hits=[candidate], translation='thermal mug 350 ml', extra={}}={}) {
  const reads=[], calls=[], audit=[];
  const answer = await searchCatalogByName(args, {
    env:{}, translateCatalogIntent:()=>translation,
    semanticCatalogCandidates:(text,scope)=>{calls.push({text,scope});return hits;},
    observeSemanticCandidates:o=>audit.push(o),
    queryWithBudget:(sql,binds)=>{reads.push({sql,binds});return {rows:sql.includes("'catalog_products'::text AS source_table")?rows:[]};},
    ...extra,
  });
  return {answer,reads,calls,audit};
}

test('strong catalog evidence after a lexical miss uses the original eligible variant, never index fields',async()=>{
  const {answer,reads,calls,audit}=await read({hits:[{...candidate,price:1,source_variant_id:'522',title:'spoof'}]});
  assert.deepEqual(calls,[{text:'保温杯 350毫升',scope:{market:'US',currency:'USD',limit:20}}]);
  assert.equal(reads.length,2);
  assert.match(reads[0].sql,/WITH lexical AS MATERIALIZED/);
  assert.ok(reads[0].binds.some(value=>Array.isArray(value)&&value[0]==='p1'));
  assert.doesNotMatch(reads[1].sql,/neighbors|semantic_sku/);
  assert.deepEqual(audit,[{eligible:['p1'],proven:['p1'],selected:'p1'}]);
  const [p]=answer.products;
  assert.equal(p.source_variant_id,'411');
  assert.equal(p.price,9);
  assert.equal(p.name_match.exact,false);
  assert.equal(p.informational_only,true);
  assert.equal(p.match_method,'semantic');
});

test('literal title keeps precedence even at lower price or higher semantic similarity',async()=>{
  const native={...example,product_key:'p2',title:'保温杯 350毫升',vector_only:false,price:12};
  const {answer,audit}=await read({rows:[example,native]});
  assert.deepEqual(answer.products.map(p=>p.product_key),['p2']);
  assert.equal(audit[0].selected,null);
});

test('cosine alone never establishes identity even with a perfect measure',async()=>{
  for (const [query,title] of [
    ['旅行箱 20英寸','Air filter 20 inch'],['化粧水 200ml','Sunscreen 200 ml'],
    ['어깨끈 있는 가방 35L','Hard shell case 35 L'],['充电器 65W 欧洲插头','Charger 65W US plug'],
    ['敏感肌用 日焼け止め 50ml','Sunscreen oily skin 50 ml'],['粉紅色水杯 350毫升','Red drinking cup 350 ml'],
    ['保温瓶 350毫升','Glass mug 350 ml'],
  ]) {
    const {answer}=await read({args:{...request,query},rows:[{...example,title}],translation:null});
    assert.equal(answer.products.length,0,query);
  }
});

test('no wrong variant, amount, negation, missing SKU, seller, or extra title option',async()=>{
  for(const patch of [
    {source_variant_id:'777'}, {canonical_url:null}, {semantic_bound:false}, {source_variant_id:null},
    {merchant_id:null}, {title:'Thermal mug 3.50 ml'}, {title:'Thermal mug 350 g'},
    {title:'Thermal mug 350 ml 2 pack'}, {title:'Thermal mug 350 ml without lid'},
    {title:'Thermal mug green 350 ml'}, {currency:'GBP'}, {price:0}, {product_key:'p2'},
  ]) assert.equal((await read({rows:[{...example,...patch}]})).answer.products.length,0,JSON.stringify(patch));
});

test('compatible near ties, weak scores and malformed rankings abstain',async()=>{
  const next={...candidate,product_key:'p2',score:0.90};
  const rows=[example,{...example,product_key:'p2'}];
  for(const hits of [[candidate,next],[candidate,candidate],[next,candidate],[{...candidate,score:0.649}],
    [{...candidate,score:Infinity}], [{...candidate,score:1.01}], [{...candidate,product_key:"p1'; select"}],
    new Array(21).fill(candidate),null]) {
    const {answer}=await read({rows,hits});
    assert.equal(answer.products.length,0);
  }
  assert.equal(bestSemantic([{proof:false,score:0.95}]),null);
});

test('do not embed PII, itinerary, shopping negatives, explicit merchant filters or private guards',async()=>{
  for(const args of [{...request,merchant_id:'m'}, {...request,market:undefined},
    ...['保温杯 350毫升 passenger: Ada Example','保温杯 350毫升 旅客名: 李明','保温杯 350毫升 user@example.com',
      '保温杯 350毫升 不带吸管','保温杯 350毫升 JFK T4 flight BA-225','保温杯','旅行先のコンセントに合う変換プラグ'].map(query=>({...request,query}))]){
    const result=await read({args,rows:[]});
    assert.equal(result.calls.length,0,args.query);
  }
});

test('price and stock filters preserve semantic candidate retrieval and enforce constraints on the bound offer',async()=>{
  const eligible = await read({args:{...request, price_min:5, price_max:11, in_stock_only:true}});
  assert.equal(eligible.calls.length, 1);
  assert.equal(eligible.answer.products.length, 1);
  assert.equal(eligible.answer.products[0].product_key, 'p1');

  const overBudget = await read({args:{...request, price_max:8}});
  assert.equal(overBudget.calls.length, 1);
  assert.equal(overBudget.answer.products.length, 0);

  const underMin = await read({args:{...request, price_min:10}});
  assert.equal(underMin.calls.length, 1);
  assert.equal(underMin.answer.products.length, 0);

  const outOfStock = await read({
    args:{...request, in_stock_only:true},
    rows:[{...example, availability:'out_of_stock', inventory_quantity:0}],
  });
  assert.equal(outOfStock.calls.length, 1);
  assert.equal(outOfStock.answer.products.length, 0);
});

test('a local model is removed before embedding, then rechecked against the selected offer',async()=>{
  for(const code of ['AZ-225','AZ-226']){
    const title='Uplink '+code+' thermal mug 350 ml';
    const result=await read({args:{...request,query:'Uplink AZ-225 保温杯 350毫升'},
      rows:[{...example,title,brand:'Uplink'}],translation:'Uplink thermal mug 350 ml'});
    assert.equal(result.calls.length,1);
    assert.equal(result.reads.length,1);
    assert.doesNotMatch(JSON.stringify([result.calls,result.reads,result.audit]),/AZ-225/);
    assert.equal(result.answer.products.length,code==='AZ-225'?1:0);
  }
});

test('only process-supplied dependencies are trusted, no callback or tool injection on fallback',async()=>{
  let invoked=false;
  const args={...request,semanticCatalogCandidates:()=>{invoked=true;return [candidate]}};
  await read({args,extra:{semanticCatalogCandidates:undefined}});
  assert.equal(invoked,false);
  assert.equal((await read({extra:{semanticCatalogCandidates:()=>{throw new Error('offline')}}})).answer.products.length,0);
});

test('the structural shortlist rejects attached color, plug, and size substitutions',()=>{
  const row={...example,_semantic_bound:true};
  for(const [q,title] of [['粉紅色水杯 350毫升','Red cup 350 ml'],['USB-A 電源 65W','USB-C charger 65W'],['露營 30厘米','Tent 30 m']]){
    const plan=semanticCandidates(q,()=>[candidate],'US','USD');
    assert.equal(semanticScore(plan,{...row,title}),null);
  }
});
