'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { registrations, platforms } = require('../src/services/isolatedUrlPilots');
const policy = require('../src/services/mcpPlatformPolicy');
const { purchaseClient, purchaseBindings } = require('../src/services/mcpPurchaseClients');
const { guide, compare, confirmations } = require('../scripts/isolated_url_pilots.cjs');
const { hosts, plan } = require('../scripts/agent_platforms.cjs');
const { acquire, beginPost, isolatedPilot, ownerLookup } = require('../src/services/urlPilotDispatch');
const { createPrivateBackendHop } = require('../src/services/privateBackendHop');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const oauth = ['agent_url_o_'+'a'.repeat(16), 'claude', 'url_pilot', 10, 'mcpc_url_'+'b'.repeat(32), 'HOST'];
const direct = ['agent_url_d_'+'c'.repeat(16), 'chance', 'url_partner', 20, null, null];
const legacy = {
  MCP_PURCHASE_CLIENT_ID:'primary', MCP_PURCHASE_AGENT_ID:'old', MCP_PURCHASE_AGENT_KEY:'old-key',
  MCP_PURCHASE_CLIENTS_JSON:'[["second","supplemental","SLOT"]]', MCP_PURCHASE_AGENT_KEY_SLOT:'other-key',
};
const key = 'ak_live_'+'d'.repeat(64);
const env = { ...legacy, MCP_PURCHASE_AGENT_KEY_HOST:key, MCP_URL_PILOT_REGISTRY_JSON:JSON.stringify([oauth,direct]) };
const quota = {agent:oauth[0],rpm:20,concurrency:2};
const proof = 'first.second.third';

test('all known platform registrations agree on credential type and never enter the legacy planner', () => {
  assert.deepEqual([...platforms].sort(), Object.keys(hosts).sort());
  for (const host of platforms) {
    for (const [row,channel] of [[oauth,'oauth'], [direct,'direct']]) {
      const valid = channel === 'direct' ? ['chance','custom'].includes(host) : host !== 'chance';
      const entry = row.with(1,host);
      const e = { ...env, MCP_URL_PILOT_REGISTRY_JSON:JSON.stringify([entry]) };
      assert.equal(registrations(e).size, Number(valid));
      assert.throws(() => plan([[host,entry[0],entry[4],entry[5],entry[3]]], {pilotInventory:true}));
      if (!valid) { assert.throws(() => guide(host, channel)); continue; }
      assert.equal(guide(host, channel).registration.mode, entry[2]);
      assert.equal(guide(host, channel).activation_approved, false);
      assert.equal(policy.profile(entry[0], e).platform, host);
      assert.equal(policy.profile(entry[0], e).mode, entry[2]);
    }
  }
});

test('a dedicated key collision or invalid isolated row never changes existing credentials', () => {
  const old = purchaseClient('primary', legacy);
  const supplemental = purchaseClient('second', legacy);
  assert.deepEqual(purchaseClient(oauth[4], env), {agentId:oauth[0], key});
  const rows = [oauth.with(0, 'old'), oauth.with(0, direct[0]), oauth.with(1,'unknown'),
    oauth.with(2,'pilot_open'), oauth.with(3,'1'), oauth.with(3,0), oauth.with(3,601), oauth.with(4,'second'),
    oauth.with(5,'SLOT'), oauth.with(5,'__proto__'), direct.with(5,'HOST'), direct.with(4,oauth[4])];
  const invalid = rows.map(row=>JSON.stringify([row,direct]));
  invalid.push(undefined,'','[','{}',JSON.stringify([oauth,oauth]),' '.repeat(32769),
    ...['1e1','10.0','10.00000000000000001'].map(n=>JSON.stringify([oauth,direct]).replace(',10,',','+n+',')));
  for (const raw of invalid) {
    const e = {...env, MCP_URL_PILOT_REGISTRY_JSON:raw};
    assert.equal(registrations(e).size,0);
    assert.equal(purchaseClient(oauth[4],e),null);
    assert.deepEqual(purchaseClient('primary',e),old);
    assert.deepEqual(purchaseClient('second',e),supplemental);
    assert.equal(policy.profile(oauth[0],e).mode,'off');
    assert.equal(policy.partnerAccess(direct[0],{},e).checkout,false);
    assert.equal(policy.partnerAccess('existing',{},e),null);
  }
  for (const name of ['MCP_PURCHASE_AGENT_KEY','MCP_PURCHASE_AGENT_KEY_SLOT']) {
    const e = {...env, [name]:key};
    assert.deepEqual(purchaseClient(name.endsWith('SLOT')?'second':'primary',e)?.key,key);
    assert.equal(purchaseClient(oauth[4],e),null);
  }
  assert.equal(purchaseClient(oauth[4],{...env, MCP_PURCHASE_AGENT_KEY_HOST:'invalid'}), null);
  for (const name of ['PIVOTA_API_KEY','SHOP_GATEWAY_AGENT_API_KEY','AGENT_AUTH_EMERGENCY_FALLBACK_KEYS']) {
    assert.equal(purchaseClient(oauth[4],{...env,[name]:'other, '+key}),null);
  }
  assert.equal(purchaseBindings({...env,MCP_AGENT_ROLLOUT_JSON:'{'}).size,2);
});

function proposal(addition) {
  const web = {primary:['primary','old'], clients:null, rollout:null, isolated:null,
    grants_hash:'a'.repeat(64),issuer:'https://api.pivota.cc',resource:'https://commerce.mcp.pivota.cc/mcp'};
  const baseline = {web, gateway:structuredClone(web), fingerprints:{old:'b'.repeat(64),partner:'c'.repeat(64)},
    first_party:[],limits_mode:'observe',pilot_enforce:null,atomic:null,overrides:'{}'};
  const candidate = structuredClone(baseline);
  candidate.web.isolated = [addition];
  candidate.gateway.isolated = structuredClone([addition]);
  candidate.fingerprints[addition[0]] = 'd'.repeat(64);
  const caller = addition[4] ? 'oauth:'+web.issuer+'#'+addition[4] : 'agent:'+addition[0];
  const quota = {rpm:20,concurrency:1};
  candidate.overrides = JSON.stringify({[caller]:quota});
  return {baseline,candidate,addition,quota,confirmed:Object.fromEntries(confirmations.map(k=>[k,true]))};
}

test('compare permits a single inert addition only, preserving absence, grants, caller budgets and prior credentials', () => {
  for (const entry of [oauth,direct]) {
    const request = proposal(entry);
    const answer = compare(request);
    assert.equal(answer.activation_approved,false);
    assert.equal(answer.previous_agents,2);
    assert.equal(JSON.stringify(answer).includes(entry[0]), false);
    for (const edit of [
      c=>{c.web.rollout=c.gateway.rollout=[];}, c=>{c.web.primary[0]='changed';},
      c=>{c.fingerprints.partner=c.fingerprints[entry[0]];}, c=>{delete c.fingerprints.partner;},
      c=>{c.atomic='1';}, c=>{c.pilot_enforce='1';}, c=>{c.limits_mode='enforce';},
      c=>{c.web.grants_hash=c.gateway.grants_hash='f'.repeat(64);}, c=>{c.first_party.push(entry[0]);},
      c=>{c.gateway.isolated=[];}, c=>{c.overrides='{}';}, c=>{c.overrides=c.overrides.replace('"rpm":20','"rpm":10,"rpm":20');},
      c=>{c.new_key='never';},
    ]) {
      const input = structuredClone(request);
      edit(input.candidate);
      assert.throws(()=>compare(input));
    }
    for (const k of confirmations) assert.throws(()=>compare({...request,confirmed:{...request.confirmed,[k]:false}}));
  }
});

test('offline comparison CLI rejects duplicate keys and unexpected data without printing input', () => {
  const input = JSON.stringify(proposal(oauth));
  for (const raw of [input, input.replace('"atomic":null','"atomic":"private-marker","atomic":null'),
    input.replace('"confirmed":','"sensitive":"private-marker","confirmed":')]) {
    const result = spawnSync(process.execPath,[require.resolve('../scripts/isolated_url_pilots.cjs'),'compare'],
      {input:raw,encoding:'utf8'});
    assert.equal(result.status, raw===input?0:1);
    assert.doesNotMatch(result.stdout+result.stderr,/private-marker|agent_url_|mcpc_url_/);
  }
});

test('an owner lookup carries proof across awaits without granting a merchant dispatch', async () => {
  assert.equal(isolatedPilot(),false);
  await ownerLookup.run(async () => {
    await Promise.resolve();
    assert.equal(isolatedPilot(),true);
    assert.equal(beginPost(),null);
  });
  assert.equal(isolatedPilot(),false);
});

test('an execution can send once, cannot dispatch after close, and holds an uncertain completion', async t => {
  let count = 0, reports = 0;
  t.mock.method(require('../src/guardrails/urlPilotReservations'),'reserve',async ()=>
    ({allowed:true, release:async()=>{ ++count; return true; }}));
  const first = await acquire(quota);
  await first.run(async()=>{
    assert.equal(isolatedPilot(),true);
    const done = beginPost();
    assert.equal(beginPost(),null);
    done();
  });
  await Promise.all([first.finish(),first.finish()]);
  assert.equal(first.run(beginPost),null);
  const second = await acquire(quota,{warn(){++reports;}});
  second.run(beginPost);
  await second.finish();
  assert.equal(reports,1);
  assert.equal(count,1);
  t.mock.method(require('../src/guardrails/urlPilotReservations'),'reserve',async()=>{throw Error();});
  assert.equal((await acquire(quota)).violation.status,503);
});

test('a local IAM failure releases the slot, an ambiguous create stays held and receipts require proof', async t => {
  let releases = 0;
  t.mock.method(require('../src/guardrails/urlPilotReservations'),'reserve',async ()=>
    ({allowed:true,release:async()=>{ ++releases; return true; }}));
  const origin = 'https://private.run.app';
  const authHeaders = () => ({'X-API-Key':key,'X-Agent-User-JWT':'mock'});
  const options = {baseUrl:origin, authHeaders, isolatedPilot:()=>true, urlPilotMode:()=> 'url_partner',
    gatewayIdentity:{getToken:async()=>proof}, env:{AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED:'1'}};
  const body = {item_source:'cart_link', product_url:'https://shop.example/products/demo', merchant_domain:'shop.example',
    variant_id:'123', quantity:1, market_country:'US'};
  const payload = Buffer.from(JSON.stringify({aud:origin,exp:Math.floor(Date.now()/1000)+5000})).toString('base64url');
  for (const failure of ['destination','metadata','rejected']) {
    let calls = 0;
    const hop = createPrivateBackendHop({env:{GATEWAY_BACKEND_ID_TOKEN_AUDIENCE:origin,GATEWAY_BACKEND_ID_TOKEN_TARGET_ORIGIN:origin},
      metadataFetch:async()=>({ok:failure!=='metadata',text:async()=> 'header.'+payload+'.signature'})});
    const client = createAgentPurchaseCreateClient({...options, baseUrl:failure==='destination'?'https://wrong.run.app':origin,
      fetchImpl:hop.wrapFetch(async()=>{++calls;return {status:403};})});
    const prepare = await acquire(quota);
    const result = await prepare.run(()=>client.preparePurchase(body));
    await prepare.finish();
    if (failure==='rejected') assert.equal(result.kind,'forbidden');
    const start = await acquire(quota);
    await start.run(()=>client.startPurchase({...body,expected_currency:'USD',payment_preference:{rail:'a2a',source:'link_policy'}}));
    await start.finish();
    assert.equal(calls, failure==='rejected'?2:0);
  }
  assert.equal(releases,5);
  let reads=0,asks=0;
  for (const isolated of [true,false]) {
    const client = createAgentPurchaseReadClient({...options, isolatedPilot:()=>isolated,
      gatewayIdentity:{getToken:async()=>{++asks;return null;}},
      fetchImpl:async()=>{++reads;return {status:404};}});
    await client.getPurchase('pp_'+'a'.repeat(24));
    assert.equal(reads,isolated?0:1);
    assert.equal(asks,1);
  }
});
