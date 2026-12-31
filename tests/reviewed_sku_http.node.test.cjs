'use strict';
// Exercise both real server mounts. Replace only partner introspection and DB IO.
// No dependency injection into the reader, name wrapper, or JSON-RPC layer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const { setup, record, query } = require('./helpers/reviewedSearch.cjs');

test('reviewed SKU integration through the authenticated partner HTTP doors', async t => {
  const {env, packet, file} = setup(t);
  const {server,port} = holdLoopbackPort();
  const agent='agent_0000000000000079', key='ak_live_'+'ab'.repeat(32);
  const original={...process.env};
  const originalFetch=global.fetch;
  t.after(() => {
    server.close();
    nock.cleanAll();
    nock.enableNetConnect();
    global.fetch=originalFetch;
    for(const k of Object.keys(process.env)) if(!(k in original)) delete process.env[k];
    Object.assign(process.env, original);
  });
  for(const k of Object.keys(process.env)) {
    if(/PROXY|DATABASE_URL|LIVE_PRICE|SHOPIFY|NAME_SEARCH|GLOBAL_CATALOG|UCP_LIVE/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, env, {
    NODE_ENV:'test', PIVOTA_ENV:'test', PORT:String(port), DB_AUTO_MIGRATE:'false',
    AGENT_CHECKOUT_STRICT:'1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT:'1',
    PIVOTA_API_BASE:'http://backend.test', PIVOTA_API_KEY:'test-token',
    CONFIRMATION_SECRET:'strict-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET:'strict-webhook-secret-0123456789',
    COMMERCE_READ_CACHE_ENABLED:'0', AGENT_AUTH_INTROSPECT_URL:'https://auth.fixture.test/agent/internal/auth/introspect',
    AGENT_AUTH_INTROSPECT_INTERNAL_KEY:'internal_test_key', INVOKE_AUTH_BYPASS_IN_TEST:'0',
    AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED:'1', NAME_SEARCH_PRIMARY_AGENT_IDS:agent,
  });
  let auth=0, reads=0, outbound=0;
  nock.disableNetConnect();
  nock.enableNetConnect('127.0.0.1:'+port);
  nock('https://auth.fixture.test').persist().post('/agent/internal/auth/introspect', b=>b.api_key===key)
    .reply(()=>{auth++;return [200,{valid:true,agent_id:agent,is_active:true,auth_source:'api_keys'}]});
  global.fetch=async()=>{outbound++;throw Error('forbidden supplier call')};
  require('../src/logger').level='silent';
  const db=require('../src/db');
  const originalQuery=db.queryWithBudget;
  t.after(()=>{db.queryWithBudget=originalQuery});
  db.queryWithBudget=async sql=>{
    reads++;
    return {rows:sql.includes('offer.sku_key')?[{...record,source_table:'catalog_products',currency:'USD',
      evidence_market:'US',store_bound:true,price:10,semantic_bound:true,vector_only:true,availability:'in_stock',
      inventory_quantity:3,catalog_track:'internal_merchant',canonical_url:packet.payload.review.listings[0].canonical_url}]:[]};
  };
  server.on('request',require('../src/server'));
  const search=async(ucp,text,more={})=>{
    const args=ucp?{meta:{'ucp-agent':{profile:'https://agent.example/p'}},
      catalog:{query:text,context:{currency:'USD',address_country:'US'},...more}}:
      {query:text,market:'US',currency:'USD',...more};
    const r=await requestTo(server).post(ucp?'/ucp/mcp':'/mcp').set('X-Agent-API-Key',key)
      .send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_catalog',arguments:args}});
    assert.equal(r.status,200);
    assert.ok(r.body.result);
    assert.doesNotMatch(JSON.stringify(r.body.result),/sku_key|offer_id|MERCHPAZ_REVIEWED/);
    return JSON.parse(r.body.result.content[0].text);
  };
  for(const ucp of [false,true]){
    const ok=await search(ucp,query);
    assert.equal(ok.products?.[0]?.[ucp?'id':'product_key'],record.product_key,JSON.stringify(ok));
    const capped=await search(ucp,query,ucp?{filters:{price:{max:900}}}:{price_max:9});
    assert.equal(capped.products?.length,0);
    process.env.NAME_SEARCH_SHOPIFY_RECOVERY_AGENT_IDS=agent;
    const prior=reads;
    const refusal=await search(ucp,'Contact buyer@example.org for '+query);
    assert.ok(!refusal.products?.length);
    if (ucp) {
      const mixed=await search(true,query,{signals:{passenger_name:'example'}});
      assert.ok(!mixed.products?.length);
    }
    assert.equal(reads,prior);
    delete process.env.NAME_SEARCH_SHOPIFY_RECOVERY_AGENT_IDS;
  }
  assert.ok(auth>0);
  fs.unlinkSync(file);
  for(const ucp of [false,true]) assert.ok(!(await search(ucp,query)).products?.length);
  assert.equal(outbound,0);
});
