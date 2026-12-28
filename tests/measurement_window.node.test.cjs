'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { active, startOf } = require('../src/config/measurementWindow');
const shipped = require('../src/config/measurementWindow.json');
const { recoOldPriceMode } = require('../src/agentSignals/recommendProducts');

const plan = { measurement: 'hosted-relevance', environment: 'production', startsAt: '2024-04-01T10:00:00Z' };
const prices = { ...plan, measurement: 'recommendation-prices' };
const env = { K_SERVICE: 'gateway', K_REVISION: 'gateway-12345-abc', PIVOTA_ENV: 'production',
  MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: 'agent_0123456789abcdef' };
const at = Date.parse(plan.startsAt);
test('shipped manifest is explicitly off or one strictly valid interval', () => {
  if (shipped.measurement === 'off') {
    assert.deepEqual(shipped, {measurement:'off', environment:null, startsAt:null});
    assert.equal(active(shipped, env, at), null);
  } else assert.ok(Number.isFinite(startOf(shipped)));
});
for (const p of [plan, prices]) {
  test(p.measurement + ' starts inclusively and stops exactly at 24h', () => {
    for (const delta of [-1, 86400000, 86400001]) assert.equal(active(p, env, at + delta), null);
    for (const delta of [0, 86399999]) assert.equal(active(p, env, at + delta), p.measurement);
    assert.equal(active(p, env, NaN), null);
    assert.equal(active({...p, environment:'staging'}, {...env,PIVOTA_ENV:'staging'}, at), p.measurement);
    assert.equal(active({...p, environment:'staging'}, env, at), null);
  });
  test(p.measurement + ' closes on configuration conflicts and unknown environments', () => {
    for (const changes of [{K_SERVICE:'worker'},{K_REVISION:undefined},{PIVOTA_ENV:'sandbox'},
      {PIVOTA_ENV:undefined},{PIVOTA_ENV:'staging'},{RECO_LIVE_PRICE_MODE:' WITHHOLD '},
      ...['','off','on','shadow','1','bad'].flatMap(v=>[
        {RECO_OLD_PRICE_WITHHOLD:v},{SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW:v}])]) {
      assert.equal(active(p, {...env,...changes}, at), null);
    }
  });
}
test('invalid times, unknown operations, extra fields and double selection fail closed', () => {
  for (const patch of [{startsAt:'2024-04-31T10:00:00Z'},{startsAt:'2024-04-01'},{startsAt:at},
    {environment:'sandbox'},{measurement:'both'},{measurement:'on'},{duration:3600},
    {measurement:['recommendation-prices','hosted-relevance']}]) {
    assert.equal(active({...plan,...patch}, env, at), null);
  }
});
test('hosted measurement vetoes other experiments and expanded scope', () => {
  for(const patch of [{MCP_CATALOG_OAUTH_TESTERS_ONLY:'0'}, {SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS:'a,b'},
    {SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS:''},{SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID:'x'},
    ...['RANK','STORE_READ','TRANSACTION','DISCOVERY_RANK','MODEL_GUARD']
      .map(k=>({['SHOPIFY_GLOBAL_CATALOG_HOSTED_'+k]:'1'}))]) {
    assert.equal(active(plan,{...env,...patch},at),null);
  }
});
test('preserve legacy explicit modes and sandbox veto', () => {
  for (const v of ['off','shadow','on']) assert.equal(recoOldPriceMode({...env,RECO_OLD_PRICE_WITHHOLD:v}),v);
  assert.equal(recoOldPriceMode({...env,PIVOTA_ENV:'sandbox',RECO_OLD_PRICE_WITHHOLD:'on'}),'off');
});
test('preview emits one valid future change, refuses overlaps and always permits off', () => {
  const { preview } = require('../scripts/preview-measurement-window.cjs');
  const off = {measurement:'off',environment:null,startsAt:null};
  const args = [plan.measurement,plan.environment,plan.startsAt];
  assert.deepEqual(preview(args,off,at-1),plan);
  assert.deepEqual(preview(['off'],prices,at),off);
  assert.throws(()=>preview(args,off,at));
  assert.throws(()=>preview(args,prices,at-1));
  assert.throws(()=>preview([...args,'extra'],off,at-1));
  assert.throws(()=>preview(['on',...args.slice(1)],off,at-1));
});
