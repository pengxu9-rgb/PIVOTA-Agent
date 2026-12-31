'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {englishProjection} = require('../src/services/catalogLanguageBridge');
const {searchCatalogByName} = require('../src/services/catalogNameSearch');
const {createInMemoryQueryWithBudget} = require('../src/services/catalogNameSearchEval');

const make = (title, i) => ({
  product_key:'cross-'+i, title, merchant_id:'merch_demo101', platform:'shopify',
  merchant_status:'active', source_product_id:'product-'+i, source_variant_id:String(500+i),
  catalog_track:'internal_merchant', source_system:'shopify_storefront_v1',
  source_domain:'connected-store.example', currency:'USD', price:15, offer_market:'US',
  availability:'in_stock', inventory_quantity:1, serving_eligible:true, sync_status:'live',
  canonical_url:'https://connected-store.example/products/'+i+'?variant='+(500+i),
});

async function run(query, names, translation, extra={}) {
  const read = createInMemoryQueryWithBudget({catalog_products:names.map(make)});
  const calls = [], text = [];
  const answer = await searchCatalogByName({query, market:'US', page_size:10}, {
    env:{}, queryWithBudget:(sql,binds,...rest) => {
      calls.push({sql,binds});
      return read(sql,binds,...rest);
    },
    translateCatalogIntent:value => { text.push(value); return translation; },
    ...extra,
  });
  assert.ok(!answer.metadata.primary_recall_degraded);
  return {titles:answer.products.map(p=>p.title), calls, text};
}
for (const [q, projected, right, ...wrong] of [
  ['水壶（蓝色，250毫升）','water bottle (blue, 250 ml)','Blue water bottle 250ml','Blue water bottle 2500ml','Red water bottle 250ml'],
  ['請找旅行水杯，玻璃，350毫升','travel cup, glass, 350 ml','Travel cup 350ml glass','Travel cup 350ml plastic','Travel cup 35ml glass'],
  ['USBハブ（4ポート・USB-A入力）','USB hub (4 ports, USB-A input)','USB hub USB-A input 4 ports','USB hub USB-C input 4 ports','USB hub USB-A input 7 ports'],
  ['기내용 캐리어(하드형, 20인치)','carry-on suitcase (hard shell, 20 inch)','Carry-on suitcase hard shell 20-inch','Carry-on suitcase hard shell 24-inch','Carry-on suitcase soft shell 20-inch'],
]) {
  test('cross-language projection requires title evidence: '+q, async () => {
    const {titles,calls,text} = await run(q, [...wrong, right], projected);
    assert.deepEqual(text,[q.normalize('NFKC')]);
    assert.deepEqual(titles,[right]);
    assert.equal(calls.length,2);
    assert.match(calls[0].sql,/ OR /);
    assert.ok(!calls[1].binds.some(v=>typeof v==='string' && /suitcase|bottle|cup|hub/.test(v)));
  });
}

test('category-independent attributes work offline without a translator', async () => {
  const {titles,text} = await run('Monitor １４インチ 黒',['Monitor white 14 inch','Monitor black 14 inches']);
  assert.deepEqual(text,[]);
  assert.deepEqual(titles,['Monitor black 14 inches']);
});

test('a native match stays first and is not relabeled', async () => {
  const {titles} = await run('水杯，350毫升',['Cup 350ml','水杯 350毫升'],'cup, 350 ml');
  assert.deepEqual(titles,['水杯 350毫升', 'Cup 350ml']);
});

test('reject translation drift, unsafe output and nonliteral option changes', () => {
  for(const [source,candidate] of [
    ['水杯，350毫升','cup 350 g'], ['水杯，350毫升','cup 35 ml'],
    ['水杯，350毫升','cup'], ['水杯，350毫升','cup 350ml and 500ml'],
    ['蓝色水杯','red cup'], ['黑色，水杯','blue cup'], ['ACME 水杯','cup'], ['ケーブル USB-C','cable USB-A'],
    ['USB-C ケーブル','USB cable C'], ['水杯','cup, passenger: Ada Example'],
    ['水杯','cup user@test.example'], ['水杯','cup\nflight'],
    ['水杯','水杯'], ['水杯',{}], ['水杯',null], ['水杯',Promise.resolve('cup')],
  ]) assert.equal(englishProjection(source,source,()=>candidate),null,source+' '+String(candidate));
  assert.equal(englishProjection('水杯','水杯',()=>{throw new Error('unavailable');}),null);
});

test('a private query or clarification never reaches a translator', async () => {
  for (const query of ['水杯 passenger: Ada Example','旅行先のコンセントに合う変換プラグ']) {
    const {text,titles,calls}=await run(query,[],null);
    assert.equal(text.length,0); assert.equal(titles.length,0); assert.equal(calls.length,0);
  }
});

test('a caller cannot supply a translation override or an untrusted catalog alias', async () => {
  const read = createInMemoryQueryWithBudget({catalog_products:[{
    ...make('Cup 200ml',0), product_payload:{title_zh:'水杯 200毫升'},
  }]});
  const answer = await searchCatalogByName({query:'水杯 200毫升',market:'US',
    translateCatalogIntent:() => 'cup 200 ml', translated_title:'cup 200 ml'},
    {env:{},queryWithBudget:read});
  assert.equal(answer.products.length,0);
});

test('a correct translation cannot restore a disallowed variant', async () => {
  const row={...make('Cup 200ml',0),source_variant_id:'997'};
  const read=createInMemoryQueryWithBudget({catalog_products:[row]});
  const answer=await searchCatalogByName({query:'水杯 200毫升',market:'US'},
    {env:{},queryWithBudget:read,translateCatalogIntent:()=> 'cup 200 ml'});
  assert.equal(answer.products.length,0);
});

test('an ambiguous model never reaches the language bridge',async()=>{
  const q='Uplink AZ-453 充電器 65W';
  const {text,titles}=await run(q,['Uplink AZ-123 charger 65W'],'Uplink charger 65W');
  assert.ok(text.every(s=>!s.includes('AZ-453')));
  assert.equal(titles.length,0);
});

test('longest color spelling wins and attributes alone are not a product', () => {
  assert.equal(englishProjection('粉红色，iPad','粉红色，iPad'), 'pink ,iPad');
  assert.equal(englishProjection('黑色 14英寸','黑色 14英寸'),null);
});

test('kilogram aliases never turn a fractional weight into an integer hit', async () => {
  const {parseNameSearchQuery,computeNameMatch}=require('../src/services/catalogNameSearch');
  for (const kg of ['千克','公斤']) {
    const q=parseNameSearchQuery('健身哑铃 5'+kg);
    assert.ok(computeNameMatch({title:'健身哑铃 5'+kg},q));
    assert.equal(computeNameMatch({title:'健身哑铃 2.5'+kg},q),null);
    assert.equal(computeNameMatch({title:'健身哑铃 5.5'+kg},q),null);
  }
});

test('local segment translation preserves Latin brand, connector, measurements and option evidence', () => {
  const {createLocalCatalogTranslator}=require('../src/services/catalogLanguageBridge');
  for (const [lang,source] of [['zh','充电器'],['ja','充電アダプター'],['ko','고속 충전기']]) {
    const seen=[];
    const component = lang === 'ko' ? 'fast charger' : 'charger';
    const fn=createLocalCatalogTranslator((locale,word)=>{seen.push([locale,word]);return component});
    const text='Acme '+source+' USB-C 65W';
    assert.equal(englishProjection(text,text,fn),'Acme '+component+' USB-C 65W');
    assert.deepEqual(seen,[[lang,source]]);
  }
});

test('untrusted or missing segment translations cannot introduce a new quantity or shed a clause', () => {
  const {createLocalCatalogTranslator}=require('../src/services/catalogLanguageBridge');
  for (const term of [undefined, '', 'charger 9W', 'charger\n5', 'www.example.org', Promise.resolve('charger')]) {
    const fn=createLocalCatalogTranslator((locale,word)=>word==='充电器'?'charger':term);
    assert.equal(englishProjection('充电器，折叠 5W','充电器，折叠 5W',fn),null);
  }
});

test('only the enrolled primary can use a server-supplied translation function', async () => {
  const {partnerNameSearchSurface} = await import('../mcp-server/src/partnerNameSearchSurface.js');
  const actor = 'agent_0000000000000081';
  const fn=()=> 'charger 65W';
  const supplied=[];
  const inner={tools:[],async callTool(){return {products:[]}}};
  const surface=partnerNameSearchSurface(inner,{
    env:{NAME_SEARCH_PRIMARY_AGENT_IDS:actor},
    invokeContext:()=>({agent_id:actor,auth_mode:'api_key'}),
    translateCatalogIntent:fn,
    searchByName:async(_,deps)=>{supplied.push(deps?.translateCatalogIntent);return {products:[]};},
  });
  await surface.callTool('search_catalog',{query:'充电器 65W',market:'US'});
  assert.deepEqual(supplied,[fn]);
  await surface.callTool('search_catalog',{query:'充电器 65W',market:'US',translateCatalogIntent:()=> 'headset'});
  assert.deepEqual(supplied,[fn]);
});

test('a positive option cannot be established by a title that explicitly excludes it', async () => {
  const result=await run('バッグ（ひも付き）', ['Bag without strap', 'Bag with strap'], 'bag strap');
  assert.deepEqual(result.titles,['Bag with strap']);
});

test('ambiguous translated options cannot be broken by listing order or price', async () => {
  for (const options of [['Tent small 3kg','Tent large 3kg'],['Tent large 3kg','Tent small 3kg']]) {
    assert.deepEqual((await run('小型帳篷 3公斤',options,'tent 3 kg')).titles,[]);
  }
});

test('compressed translation cannot discard a separate attribute even on a sparse page', () => {
  const {createLocalCatalogTranslator}=require('../src/services/catalogLanguageBridge');
  const fn=createLocalCatalogTranslator(()=> 'tent');
  assert.equal(englishProjection('帳篷 小型 3公斤','帳篷 小型 3公斤',fn),null);
});

test('translated category metadata cannot displace a native match before the 40-row cap', async () => {
  const rows=Array.from({length:40}, (_,i)=>({...make('雑貨品',i),name_norm:'雑貨品 case'}));
  rows.push(make('パスポートケース',50));
  const queryWithBudget=createInMemoryQueryWithBudget({catalog_products:rows});
  const out=await searchCatalogByName({query:'パスポートケース',market:'US',page_size:10},
    {env:{},queryWithBudget,translateCatalogIntent:()=> 'passport case'});
  assert.deepEqual(out.products.map(p=>p.title),['パスポートケース']);
});
