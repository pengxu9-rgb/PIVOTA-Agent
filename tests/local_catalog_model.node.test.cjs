'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {searchCatalogByName} = require('../src/services/catalogNameSearch');
const {hasSensitiveCatalogText, prepareShopifyQuery} = require('../src/services/catalogSearchQuery');
const {privateRetailArgs, privateRetailResponse} = require('../src/services/retailInputPrivacy');

const actor = 'agent_0000000000000041';
const query = 'Uplink AZ-453 shampoo 100ml';
const args = { query, market: 'US', currency: 'USD', page_size: 10 };
const catalog = {
  source_table: 'catalog_products', merchant_id: 'm', product_key: 'p',
  source_product_id: 'prod', title: query, brand: 'Uplink', currency: 'USD', price: 12,
  source_variant_id: '411', canonical_url: 'https://example.org/products/foo?variant=411',
  catalog_track: 'internal_merchant', availability: 'in_stock', inventory_quantity: 3,
};
function lane(rows = [catalog], options = {}) {
  const calls = [], sent = [];
  const deps = {
    env: {}, overlayLivePrices: async () => { sent.push('overlay'); throw Error('unexpected'); },
    queryWithBudget: async (sql, params) => { calls.push({sql,params}); return {rows}; },
    ...options,
  };
  return { calls, sent, read: input => searchCatalogByName(input, deps) };
}
async function remote(l, env = { NAME_SEARCH_PRIMARY_AGENT_IDS: actor }) {
  const {partnerNameSearchSurface} = await import('../mcp-server/src/partnerNameSearchSurface.js');
  const {partnerSlimToolSurface} = await import('../mcp-server/src/partnerSlimToolSurface.js');
  const {partnerSearchAnswerSurface} = await import('../mcp-server/src/partnerSearchAnswer.js');
  const {createRemoteMcpAdapter} = await import('../mcp-server/src/remoteMcpAdapter.js');
  const opts = { env, invokeContext: () => ({auth_mode:'api_key', agent_id: actor}), searchByName:l.read };
  const inner = {tools:[],callTool:async () => { l.sent.push('inner'); throw Error('unexpected'); }};
  const primary = partnerNameSearchSurface(inner,opts);
  const outer = partnerSearchAnswerSurface(partnerSlimToolSurface(primary,opts),opts);
  const rpc = createRemoteMcpAdapter(outer,{authenticate:async () => ({agent_id:actor})});
  return async (input = args) => {
    const logs = [];
    const out = await rpc.handleJsonRpc({observe:x=>logs.push(x),body:{
      jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_catalog',arguments:input},
    }});
    assert.equal(out.headers['cache-control'],'private, no-store');
    assert.ok(!JSON.stringify(logs).includes('AZ-453'));
    return out.body.result;
  };
}

test('the model can match a proof-bearing local result without entering SQL or a provider',async () => {
  const l = lane();
  const value = await l.read(args);
  assert.equal(value.products[0].source_variant_id,'411');
  assert.equal(l.calls.length,1);
  assert.doesNotMatch(JSON.stringify(l.calls),/453|exact_names/);
  assert.deepEqual(l.sent,[]);
  assert.equal(hasSensitiveCatalogText(query),true);
  assert.equal(prepareShopifyQuery(query),null);
  assert.equal(privateRetailArgs('search_catalog',args),true);
  assert.equal(privateRetailResponse('search_catalog',args),true);
});

test('only authenticated native primary gets a projected private local result',async () => {
  const l=lane();
  const value=await (await remote(l))();
  assert.ok(!value.isError);
  const result=JSON.parse(value.content[0].text);
  assert.equal(result.products.length,1);
  assert.equal(result.metadata.name_search,undefined);
  assert.equal(l.calls.length,1);
  assert.deepEqual(l.sent,[]);
});
for(const settings of [{}, {NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS:actor}]) {
  test('unenrolled or fallback only cannot receive the local exception',async () => {
    const l=lane();
    assert.equal((await (await remote(l,settings))()).isError,true);
    assert.deepEqual([l.calls,l.sent],[[],[]]);
  });
}
test('a scope on a withheld query cannot fall through to a provider',async () => {
  const l=lane();
  const call=await remote(l);
  for(const extra of [{currency:'SGD'},{store_domain:'example.org'},{brand:'Uplink'},{passenger:'Tavi'},{page_size:0},{query:query+' under $20'}]) {
    assert.equal((await call({...args,...extra})).isError,true);
  }
  assert.deepEqual([l.calls,l.sent],[[],[]]);
});
test('proof requires exact brand, model and variant with the requested offer constraints',async () => {
  for(const drift of [{title:'Uplink AZ-454 shampoo 100ml'}, {brand:'Other'}, {title:'Other AZ-453 shampoo 100ml'},
    {title:'Uplink AZ-453 AZ-454 shampoo 100ml'}, {title:'Uplink AZ-4530 shampoo 100ml'},
    {source_variant_id:'412'}, {source_variant_id:null}, {price:35}, {availability:'out_of_stock',inventory_quantity:0}]) {
    const l=lane([{...catalog,...drift}]);
    assert.equal((await l.read({...args,in_stock_only:true,price_max:20})).products.length,0);
    assert.deepEqual(l.sent,[]);
  }
});
test('live overlays and recovery tickets remain withheld',async () => {
  for(const options of [{env:{NAME_SEARCH_LIVE_PRICE_ENABLED:'1'}},{nameReadTicket:{}}]) {
    const l=lane([catalog],options);
    assert.equal((await l.read(args)).metadata.name_search.reason,'query_sensitive');
    assert.deepEqual([l.calls,l.sent],[[],[]]);
  }
});
test('contact and itinerary combinations refuse before the first read',async () => {
  const l=lane();
  const call=await remote(l);
  const cases=['AZ-453','socks AZ-453','Uplink AZ-453 shampoo','John AZ-453 shampoo 100ml',
    'Tavi Relmont AZ-453 shampoo 100ml','Uplink UA-453 shampoo 100ml','Uplink AZ-453 shampoo 100ml / IL-234',
    ...['passenger: Joe','signed for by Zed Noon','flight','PNR ZX5RE2','LAX','pickup at 10:15',
      'name on order Zed Noon','Ava Smith','王小明','预约航班','搭乗者氏名：z','예약자명','demo@example.org','+1 415 555 0198']
      .map(text=>query+', '+text)];
  for (const [i,text] of cases.entries()) {
    const input={...args,query:text};
    assert.equal((await l.read(input)).metadata.name_search.reason,'query_sensitive',String(i));
    assert.equal((await call(input)).isError,true,String(i));
    assert.equal(prepareShopifyQuery(text),null,String(i));
  }
  assert.deepEqual([l.calls,l.sent],[[],[]]);
});

for (const [input, title] of [
  ['Find Uplink AZ-453 shampoo 100ml', query],
  ['Find a seller for Uplink AZ-453 shampoo 100ml', query],
  ['想买Uplink AZ-453 洗发水，100毫升，清新', 'Uplink AZ-453 洗发水 100毫升 清新'],
  ['유플링크 AZ-453 캔 음료 4개입', '유플링크 AZ-453 캔 음료 4개입'],
  ['Uplink AZ-453 swim fins, EU 42, blue', 'Uplink AZ-453 swim fins EU 42 blue'],
]) {
  test('local request and model proof for '+input, async () => {
    const l = lane([{...catalog,title}]);
    assert.equal(prepareShopifyQuery(input),null);
    const result = await (await remote(l))({...args,query:input});
    assert.equal(JSON.parse(result.content[0].text).products?.length,1);
    assert.equal(l.calls.length,1);
    assert.doesNotMatch(JSON.stringify(l.calls[0].params),/453/);
    assert.deepEqual(l.sent,[]);
  });
}

test('a private shopping prefix binds only a recognized noun and a required measurement',async () => {
  const input='Show me purchase options for portable speaker, 12 W, striped';
  const l=lane([{...catalog,title:'Uplink portable speaker 12 W striped'}]);
  assert.equal(prepareShopifyQuery(input),null);
  const value=await (await remote(l))({...args,query:input});
  assert.equal(JSON.parse(value.content[0].text).products?.length,1);
  assert.equal(l.calls.length,1);
  assert.doesNotMatch(l.calls[0].sql, /exact_names/);
  assert.deepEqual(l.calls[0].params,['%speaker%', ['US'], 'USD', 40, '12']);
  assert.deepEqual(l.sent,[]);
  for(const title of ['Uplink portable speaker 120 W striped','Uplink portable speaker 12 W solid','Uplink desktop speaker 12 W striped']) {
    const wrong=lane([{...catalog,title}]);
    assert.equal((await wrong.read({...args,query:input})).products.length,0);
  }
});

test('discovery commands never excuse an explicit identity, address, carrier or itinerary',async () => {
  const l=lane();
  const call=await remote(l);
  for (const [i,text] of [
    'zed example, 12 W, striped','portable speaker, 12 W, zed example',
    'portable speaker, 12 W, passenger: Tavi', 'portable speaker, 12 W, flight AZ-453',
    'portable speaker, 12 W, user@example.com', 'portable speaker, 12 W, +1 415 555 0198',
    'portable speaker, 12 W, 200 main street', 'portable speaker, 12 W, for Tavi Relmont',
    'Uplink UA-453 shampoo 100ml','Uplink AZ-453 shampoo 100ml, booking holder is Zed Noon',
    'Uplink AZ-453 shampoo 100ml, 王小明','Uplink AZ-453 shampoo 100ml, 乗客名: Tavi',
    'Uplink AZ-453 shampoo 100ml, 예약자명', 'Tavi Relmont AZ-453 shampoo 100ml',
  ].entries()) {
    const input={...args,query:'Find a seller for '+text};
    assert.equal((await l.read(input)).metadata.name_search.reason,'query_sensitive',String(i));
    const res=await call(input);
    assert.equal(res.isError,true,String(i));
    assert.equal(prepareShopifyQuery(input.query),null,String(i));
  }
  assert.deepEqual([l.calls,l.sent],[[],[]]);
});
