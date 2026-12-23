'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { projectPurchaseView } = require('../src/agenpas/view');
const { access, admit } = require('../src/services/mcpPlatformPolicy');

test('expired, revoked, mixed and malformed grants cannot promote a buyer', () => {
  const outcome = { mode: 'oauth', claims: { iss: 'https://issuer.example', client_id: 'client', sub: 'abc', scope: 'pivota.checkout' } };
  const key = createHash('sha256').update(JSON.stringify(['buyer-v1', 'agent', 'https://issuer.example', 'client', 'abc'])).digest('hex');
  const env = { MCP_PURCHASE_CLIENT_ID: 'client', MCP_PURCHASE_AGENT_ID: 'agent', MCP_AGENT_ROLLOUT_JSON: '[]',
    MCP_PILOT_BUYERS_JSON: JSON.stringify([[key, 0, 100, true]]) };
  assert.equal(access(outcome, env, 0).pilot, false);
  env.MCP_AGENT_ROLLOUT_JSON = '[["agent","claude","pilot",1]]';
  assert.equal(access(outcome, env, 0).pilot, true);
  assert.equal(access(outcome, env, 100000).pilot, false);
  outcome.claims.scope += ' pivota.discovery';
  assert.equal(access(outcome, env, 0).pilot, false);
  outcome.claims.scope = 'pivota.checkout';
  for (const data of [null, 'broken', [[key, 0, 100, false]], [[key, 0, 100, true], [key, 0, 100, true]]]) {
    env.MCP_PILOT_BUYERS_JSON = JSON.stringify(data);
    assert.equal(access(outcome, env, 0).pilot, false);
  }
  env.MCP_AGENT_ROLLOUT_JSON = '{}';
  assert.equal(access(outcome, env, 0).mode, 'off');
});

test('per-agent caps, cross-door denial, bounded telemetry and no batch escape', () => {
  const logs = [];
  const call = { method: 'tools/call', params: { name: 'get_product', arguments: { value: 'private' } } };
  const p = { agent: 'a', mode: 'discovery', rpm: 1, platform: 'grok' };
  const attempt = (input, rpc = call, door = 'mcp', now = 1) => admit(input, rpc, door, { info: event => logs.push(event) }, now);
  assert.equal(attempt(p), null);
  assert.equal(attempt(p), 'throttle');
  assert.equal(attempt({ ...p, agent: 'b' }), null);
  assert.equal(attempt(p, call, 'mcp', 60001), null);
  assert.equal(attempt(p, [call]), 'deny');
  assert.equal(attempt(p, call, 'ucp_mcp'), 'deny');
  assert.equal(attempt(p, { method: 'tools/call', params: { name: 'private' } }), 'deny');
  assert.equal(JSON.stringify(logs).includes('private'), false);
  assert.equal(logs[1].decision, 'throttle');
});

test('eligibility, unknown setup and reconciliation are different buyer states', () => {
  const id = 'ap_' + '1'.repeat(24);
  const view = (state, code, hold = false) => projectPurchaseView({
    purchase_id: 'pp_' + '2'.repeat(24), rail: 'a2a', rail_purchase_id: id, state,
    reconciliation_required: hold, detail: { id, last_error_code: code, merchant_domain: 'merchant.example' },
  }, { purchaseId: id, reconciliationHold: true });
  assert.match(view('failed', 'vic_card_ineligible').outcome.title, /ineligible/);
  assert.match(view('failed', 'vic_eligibility_unknown').outcome.title, /unconfirmed/);
  assert.match(view('failed', 'token_request_unresolved').outcome.title, /setup/);
  const pending = view('locking', 'outcome_unknown:unexpected_text:200');
  assert.match(pending.outcome.title, /payment setup/);
  assert.equal(pending.outcome.retry_hint, false);
  for (const state of ['locking', 'placing', 'failed']) {
    const held = view(state, 'vic_card_ineligible', true);
    assert.equal(held.outcome.outcome_unknown, true);
    assert.equal(held.outcome.retry_hint, false);
    assert.doesNotMatch(held.outcome.title, /ineligible/);
    if (state === 'locking') assert.match(held.outcome.title, /payment setup/);
  }
});

test('a verified direct partner JWT is scoped to its agent and issuer', () => {
  const { partnerAccess } = require('../src/services/mcpPlatformPolicy');
  const session = { identity_diagnostics: { verified: true }, claims: { iss: 'https://id.example', sub: 'user' } };
  const digest = createHash('sha256').update(JSON.stringify(['buyer-v1','a','https://id.example','direct','user'])).digest('hex');
  const env = { MCP_AGENT_ROLLOUT_JSON: '[["a","chance","pilot",30],["b","custom","pilot",20]]',
    MCP_PILOT_BUYERS_JSON: JSON.stringify([[digest, Math.floor(Date.now() / 1000) - 30, Math.floor(Date.now() / 1000) + 3600, true]]) };
  assert.equal(partnerAccess('a', session, env).pilot, true);
  assert.equal(partnerAccess('b', session, env).pilot, false);
  assert.equal(partnerAccess('a', { claims: session.claims }, env).pilot, false);
  assert.equal(partnerAccess('a', null, env).pilot, false);
  const guest = { ...session, claims: { ...session.claims, sub: 'mcpguest_fixture' } };
  const guestKey = createHash('sha256').update(JSON.stringify(
    ['buyer-v1', 'a', guest.claims.iss, 'direct', guest.claims.sub])).digest('hex');
  env.MCP_PILOT_BUYERS_JSON = JSON.stringify([[guestKey, 0, 100, true]]);
  assert.equal(partnerAccess('a', guest, env, 1).pilot, false);
});

test('pilot_open is explicit per agent and the unset OAuth fallback is limited to the primary pair', () => {
  const env = { MCP_PURCHASE_CLIENT_ID: ' primary ', MCP_PURCHASE_AGENT_ID: ' agent ',
    MCP_PURCHASE_CLIENTS_JSON: '[["supplement","other","OTHER"]]' };
  const claims = { iss: 'https://issuer.example', client_id: 'primary', sub: 'buyer', scope: 'pivota.checkout' };
  const policy = changes => access({ mode: 'oauth', claims: { ...claims, ...changes } }, env);
  assert.equal(policy().mode, 'pilot_open');
  assert.equal(policy().pilot, true);
  assert.equal(policy({ client_id: 'supplement' }).pilot, false);
  assert.equal(policy({ client_id: ' primary ' }), null);
  assert.equal(policy({ client_id: 'unbound' }), null);
  for (const raw of ['[]', '', 'null', 'bad', '[["agent","chatgpt","pilot_open",0]]',
    '[["agent","chatgpt","pilot_open",30],["agent","chatgpt","off",30]]']) {
    env.MCP_AGENT_ROLLOUT_JSON = raw;
    assert.equal(policy().pilot, false);
  }
  env.MCP_AGENT_ROLLOUT_JSON = '[["agent","chatgpt","pilot",30],["other","grok","pilot_open",1]]';
  env.MCP_PILOT_BUYERS_JSON = 'malformed';
  assert.equal(policy().pilot, false);
  const other = changes => policy({ client_id: 'supplement', ...changes });
  assert.equal(other().pilot, true);
  for (const changes of [{ sub: '' }, { sub: 'mcpguest_demo' }, { sub: ' ' }, { iss: null },
    { scope: 'pivota.discovery' }, { scope: 'pivota.discovery pivota.checkout' }]) {
    assert.equal(other(changes).pilot, false);
  }
  const canStart = (sub, now) => admit(other({ sub }), { method: 'tools/call', params: { name: 'start_purchase' } },
    'mcp', { info() {} }, now);
  assert.equal(canStart('one', 1), null);
  assert.equal(canStart('one', 2), 'throttle');
  assert.equal(canStart('two', 2), null);
});

test('direct pilot_open requires a verified buyer bound to the caller, and preserves ordinary partner tools', () => {
  const { partnerAccess, filter } = require('../src/services/mcpPlatformPolicy');
  const env = { PIVOTA_ENV: 'production' };
  const claims = { iss: 'https://issuer.example', sub: 'buyer' };
  const session = { agent_id: 'direct', identity_diagnostics: { verified: true }, claims };
  const policy = s => partnerAccess('direct', s, env);
  assert.equal(policy(session), null);
  for (const raw of ['[]', 'bad', '[["other","custom","pilot_open",30]]']) {
    env.MCP_AGENT_ROLLOUT_JSON = raw;
    const p = policy(session);
    const names = ['create_checkout_session', 'get_order', 'read_storefront_product', 'prepare_purchase', 'start_purchase'];
    const out = filter({ body: { result: { tools: names.map(name => ({ name })) } } }, p);
    assert.deepEqual(out.body.result.tools.map(t => t.name), names.slice(0, 3));
    for (const [i, name] of names.entries()) {
      assert.equal(admit(p, { method: 'tools/call', params: { name } }, 'mcp', { info() {} }), i < 3 ? null : 'deny');
    }
    assert.equal(admit(p, [{ method: 'tools/call', params: { name: 'start_purchase' } }], 'mcp', { info() {} }), 'deny');
  }
  env.PIVOTA_ENV = 'sandbox';
  assert.equal(policy(session), null);
  env.MCP_AGENT_ROLLOUT_JSON = 'bad';
  assert.equal(policy(session).denyPurchasesOnly, true);
  env.MCP_AGENT_ROLLOUT_JSON = '[["direct","custom","pilot_open",30]]';
  assert.equal(policy(session).pilot, true);
  for (const bad of [null, {}, { claims }, { ...session, agent_id: 'other' },
    { ...session, claims: { ...claims, sub: 'mcpguest_demo' } },
    { ...session, claims: { ...claims, iss: '' } }, { ...session, claims: { ...claims, sub: '' } },
    { ...session, identity_diagnostics: { verified: false } },
    { ...session, identity_diagnostics: { verified: true, issuer_binding: { agent_id: 'other', iss: claims.iss } } }]) {
    assert.equal(policy(bad).pilot, false);
  }
});

test('reviewers have an expiring discovery-only registration', () => {
  const claims = { iss: 'https://example.com', client_id: 'r', sub: 'review', scope: 'pivota.discovery' };
  const digest = createHash('sha256').update(JSON.stringify(['review-v1','a',claims.iss,'r','review'])).digest('hex');
  const env = { MCP_PURCHASE_CLIENT_ID: 'r', MCP_PURCHASE_AGENT_ID: 'a',
    MCP_AGENT_ROLLOUT_JSON: '[["a","claude","review",30]]', MCP_REVIEWERS_JSON: JSON.stringify([[digest, 0, 7, true]]) };
  const config = ms => access({mode:'oauth', claims}, env, ms);
  assert.equal(config(1).mode, 'review');
  assert.equal(config(1).pilot, false);
  assert.equal(config(7000).mode, 'off');
  claims.scope = 'pivota.checkout';
  assert.equal(config(1).mode, 'review');
  assert.equal(config(1).pilot, false);
  assert.equal(config(7000).mode, 'off');
  claims.scope += ' pivota.discovery';
  assert.equal(config(1).mode, 'off');
});

test('default policy leaves ordinary OAuth, API keys and other dialect handshakes intact', () => {
  const { managedPartner } = require('../src/services/mcpPlatformPolicy');
  const env = { MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_CLIENT_ID: 'bound', MCP_PURCHASE_AGENT_ID: 'access_test' };
  const consent = (id, scope = 'pivota.checkout') => access({ mode: 'oauth', claims: { client_id: id, scope } }, env);
  assert.equal(consent('unbound'), null);
  assert.equal(consent('unbound', 'pivota.discovery').pilot, false);
  const p = consent('bound');
  const log = { info() {} };
  for (let i = 0; i < 100; i++) assert.equal(admit(p, {method:'tools/call', params:{name:'get_product'}}, 'mcp', log), null);
  for (const door of ['host_commerce','ucp_mcp']) {
    for (const method of ['initialize','notifications/initialized','ping']) {
      assert.equal(admit(p, {method}, door, log), null);
    }
    assert.equal(admit(p, {method:'tools/call', params:{name:'start_purchase'}}, door, log), 'deny');
  }
  for (const raw of ['null', 'bad', 'x'.repeat(32769), JSON.stringify(Array(66).fill(['x','chance','pilot',1]))]) {
    env.MCP_AGENT_ROLLOUT_JSON = raw;
    assert.equal(managedPartner('other', env), false);
    assert.equal(consent('bound').pilot, false);
  }
});

const LISTS = [['reviewer', 'MCP_REVIEWERS_JSON', 'review-v1', 7], ['buyer', 'MCP_PILOT_BUYERS_JSON', 'buyer-v1', 30],
  ['search', 'MCP_CATALOG_TESTERS_JSON', 'search-v1', 30]];

test('a grant counts only in its own list, and a search tester may not buy', () => {
  const { approved } = require('../src/services/mcpPlatformPolicy');
  const c = { iss: 'https://issuer.example', client_id: 'client', sub: 'abc', scope: 'pivota.checkout' };
  const row = prefix => [createHash('sha256').update(JSON.stringify([prefix, 'a', c.iss, c.client_id, c.sub])).digest('hex'), 1, 100, true];
  for (const [kind] of LISTS) {
    for (const [, setting] of LISTS) {
      for (const [owner, home, prefix] of LISTS) {
        const right = owner === kind && setting === home;
        assert.equal(approved('a', c, { [setting]: JSON.stringify([row(prefix)]) }, 2000, kind), right, [kind, setting, prefix].join(' '));
      }
    }
  }
  const env = { MCP_PURCHASE_CLIENT_ID: 'client', MCP_PURCHASE_AGENT_ID: 'a', MCP_AGENT_ROLLOUT_JSON: '[["a","chatgpt","pilot",30]]',
    MCP_CATALOG_TESTERS_JSON: JSON.stringify([row('search-v1')]) };
  assert.equal(access({ mode: 'oauth', claims: c }, env, 2000).pilot, false);
  env.MCP_PILOT_BUYERS_JSON = JSON.stringify([row('buyer-v1')]);
  assert.equal(access({ mode: 'oauth', claims: c }, env, 2000).pilot, true);
});

test('runtime rejects excessive grant lifetimes even shortly before expiry', () => {
  const { approved } = require('../src/services/mcpPlatformPolicy');
  const c = { iss: 'https://issuer.example', client_id: 'client', sub: 'abc' };
  for (const [kind, setting, prefix, days] of LISTS) {
    const key = createHash('sha256').update(JSON.stringify([prefix,'a',c.iss,c.client_id,c.sub])).digest('hex');
    const ttl = days * 86400;
    const testGrant = (row, now) => approved('a', c, { [setting]: JSON.stringify([row]) }, now*1000, kind);
    assert.equal(testGrant([key, 1, ttl + 1, true], ttl), true);
    assert.equal(testGrant([key, 1, ttl + 2, true], ttl), false);
    assert.equal(testGrant([key, 5, 9, true], 3), false);
    const row = [key, 1, 10, true, 'a'.repeat(64)];
    assert.equal(testGrant(row, 2), kind === 'buyer');
    assert.equal(testGrant([...row.slice(0,4), 'bad'], 2), false);
    const duplicate = ['b'.repeat(64), ...row.slice(1)];
    assert.equal(approved('a', c, { MCP_PILOT_BUYERS_JSON: JSON.stringify([row, duplicate]) }, 2000), false);
  }
});

test('pilot and reviewer grants isolate bad rows and deny every ambiguous identity', () => {
  const claims = { iss: 'https://issuer.example', client_id: 'bound', scope: 'pivota.checkout' };
  for (const review of [false, true]) {
    const mode = review ? 'review' : 'pilot';
    const setting = review ? 'MCP_REVIEWERS_JSON' : 'MCP_PILOT_BUYERS_JSON';
    const env = { MCP_PURCHASE_CLIENT_ID: 'bound', MCP_PURCHASE_AGENT_ID: 'a',
      MCP_AGENT_ROLLOUT_JSON: JSON.stringify([['a', 'chatgpt', mode, 30]]) };
    const grant = sub => [createHash('sha256').update(JSON.stringify([
      review ? 'review-v1' : 'buyer-v1', 'a', claims.iss, claims.client_id, sub,
    ])).digest('hex'), 1, 20, true];
    const allowed = sub => {
      const p = access({ mode: 'oauth', claims: { ...claims, sub } }, env, 2000);
      return review ? p.mode === 'review' && !p.pilot : p.pilot;
    };
    const good = grant('good');
    const bad = grant('bad');
    const owner = 'c'.repeat(64);
    for (const conflict of [
      [null, {}, [], [[]], [bad[0], 1, 32 * 86400, true]],
      [bad, [bad[0]]], [bad, [bad[0], 1, 20, false]], [bad, bad],
      [[...bad, {}]], [[...bad, owner], [...grant('other'), owner]],
      [[...bad, owner], [null, 1, 20, true, owner]],
    ]) {
      for (const rows of [[good, ...conflict], [...conflict].reverse().concat([good])]) {
        env[setting] = JSON.stringify(rows);
        assert.equal(allowed('good'), true);
        assert.equal(allowed('bad'), false);
        assert.equal(allowed('other'), false);
      }
    }
    for (const raw of ['[', '{}', JSON.stringify([good, ...Array(350).fill(null)]),
      JSON.stringify([good]) + ' '.repeat(32768)]) {
      env[setting] = raw;
      assert.equal(allowed('good'), false);
    }
  }
});

test('repeated payment codes produce one AgenPaz message without internal program names', () => {
  const id = 'ap_' + '1'.repeat(24);
  for (const code of ['vic_card_ineligible','vic_eligibility_unknown']) {
    const v = projectPurchaseView({ purchase_id: 'pp_' + '2'.repeat(24), rail: 'a2a', rail_purchase_id: id,
      state: 'failed', last_error_code: code, detail: { id, last_error_code: code } }, { purchaseId: id });
    assert.match(v.outcome.message, /AgenPaz/);
    assert.doesNotMatch(v.outcome.message, /Visa Intelligent Commerce|store's checkout/);
  }
});

test('one malformed or duplicate agent cannot disable another registration', () => {
  const { profile } = require('../src/services/mcpPlatformPolicy');
  const a = ['a', 'chatgpt', 'pilot', 20];
  const b = ['b', 'custom', 'pilot', 20];
  for (const invalid of [null, {}, [], ['b'], ['b','custom','pilot',0], ['b','custom','bad',30]]) {
    const env = { MCP_AGENT_ROLLOUT_JSON: JSON.stringify([invalid, a]) };
    assert.equal(profile('a', env).mode, 'pilot');
    assert.notEqual(profile('b', env).mode, 'pilot');
  }
  const env = { MCP_AGENT_ROLLOUT_JSON: JSON.stringify([b, a, b]) };
  assert.equal(profile('a', env).mode, 'pilot');
  assert.equal(profile('b', env).mode, 'off');
});

test('rate limiting separates verified buyers and survives a new session without logging identity', () => {
  const env = { MCP_PURCHASE_CLIENT_ID: 'r', MCP_PURCHASE_AGENT_ID: 'rate',
    MCP_AGENT_ROLLOUT_JSON: '[["rate","chatgpt","discovery",1]]' };
  const logs = [];
  const call = (sub, jti, now) => {
    const p = access({ mode:'oauth', claims:{ iss:'https://issuer.example', client_id:'r', sub, jti, scope:'pivota.discovery' } }, env);
    return admit(p, { method:'tools/call', params:{ name:'get_product' } }, 'mcp', { info:e => logs.push(e) }, now);
  };
  assert.equal(call('private_one', 'first', 1), null);
  assert.equal(call('private_one', 'second', 2), 'throttle');
  assert.equal(call('private_two', 'second', 3), null);
  assert.equal(call('private_one', 'third', 60001), null);
  assert.doesNotMatch(JSON.stringify(logs), /private_|bucket|issuer.example/);
});

test('a full agent table cannot throttle or reset another agent’s buyers', () => {
  const call = (agent, bucket, now, name = 'get_product') => admit(
    { agent, bucket, mode: 'pilot', pilot: true, checkout: true, rpm: 1 },
    { method: 'tools/call', params: { name, arguments: { order_id: 'ap_' + '0'.repeat(24) } } },
    'mcp', { info() {} }, now);
  const t = 200000;
  assert.equal(call('quiet', 'existing', t), null);
  for (let i = 0; i < 10000; i++) assert.equal(call('busy', String(i), t), null);
  assert.equal(call('busy', 'new', t + 1), 'throttle');
  assert.equal(call('busy', 'new', t + 1, 'get_order'), null);
  assert.equal(call('quiet', 'existing', t + 1), 'throttle');
  assert.equal(call('quiet', 'new', t + 1, 'start_purchase'), null);
  assert.equal(call('quiet', 'new', t + 2, 'start_purchase'), 'throttle');
  assert.equal(call('busy', 'new', t + 59999), 'throttle');
  assert.equal(call('busy', 'new', t + 60000), null);
  assert.equal(call('quiet', 'new', t + 60000), 'throttle');
  assert.equal(call('quiet', 'new', t + 60001), null);
});

test('mixed token and card diagnostics avoid merchant blame and preserve reconciliation', () => {
  const id = 'ap_' + '1'.repeat(24);
  const outcome = (a, b) => projectPurchaseView({ purchase_id: 'pp_' + '2'.repeat(24), rail:'a2a',
    rail_purchase_id:id, state:'failed', last_error_code:a, detail:{id, last_error_code:b} }, {purchaseId:id}).outcome;
  for (const code of ['token_request_unresolved','vic_card_ineligible','token_failed','checkout_card_unavailable']) {
    const mixed = outcome('checkout_form_error', code);
    assert.doesNotMatch(mixed.message, /store's checkout|declined/i);
    assert.equal(mixed.retry_hint, false);
    assert.equal(outcome('money_result_seen', code).outcome_unknown, true);
  }
});

test('receipt inventory and execution reject conflicting identities or deployments even with a valid rollout', () => {
  const bridge = require('../src/services/mcpPurchaseIdentity');
  const env = { AGENPAZ_ORDER_HISTORY_ENABLED: '1', MCP_AGENT_ROLLOUT_JSON: '[["app","custom","pilot_open",60]]' };
  const auth = { auth_mode: 'api_key', agent_id: 'app', raw_token: 'key' };
  const headers = { 'x-agent-api-key': 'key', 'x-agent-user-jwt': 'jwt' };
  const session = {
    agent_id: 'app', acp_session_id: 's', user_ref: 'u', claims: { iss: 'https://id.example', sub: 'buyer' },
    identity_diagnostics: { verified: true },
  };
  for (const method of ['tools/list', 'tools/call']) {
    const req = { headers, invokeAuth: auth, body: { method, params: { name: 'list_recent_orders' } } };
    const allowed = (context = {}, overrides = {}) => bridge.withPurchaseIdentity(
      { door: 'mcp', outcome: { mode: 'disabled' }, req, session, ...context },
      () => bridge.recentOrdersAllowed(), { ...env, ...overrides });
    assert.equal(allowed(), true);
    assert.equal(bridge.recentOrdersAllowed(), false);
    for (const door of ['ucp_mcp', 'host_commerce_mcp', 'public_mcp']) assert.equal(allowed({ door }), false);
    for (const bad of [
      { syntheticCaller: { mode: 'observe' } },
      { invokeAuth: { ...auth, auth_degraded: true } },
      { headersDistinct: { 'x-agent-user-jwt': ['jwt', 'jwt'] } },
      { headersDistinct: { 'x-agent-api-key': ['key', 'key'] } },
      { headers: { ...headers, 'x-agent-api-key': 'key,key' } },
      { headers: { ...headers, 'x-api-key': 'key' } },
    ]) assert.equal(allowed({ req: { ...req, ...bad } }), false);
    for (const bad of [
      { agent_id: 'other' }, { acp_session_id: '' }, { identity_diagnostics: { verified: false } },
      { identity_diagnostics: { verified: true, issuer_binding: { agent_id: 'app', iss: 'other' } } },
    ]) assert.equal(allowed({ session: { ...session, ...bad } }), false);
    assert.equal(allowed({}, { PIVOTA_ENV: 'sandbox' }), false);
    assert.equal(allowed({}, { AGENPAZ_ORDER_HISTORY_ENABLED: 'true' }), false);
  }
});

test('receipt enumeration is rate limited and never consumes the known-ID recovery exception', () => {
  const profile = { agent: 'receipt_app', bucket: 'u', mode: 'pilot', pilot: true, checkout: true, rpm: 1 };
  const call = (name, door = 'mcp', p = profile) => admit(p,
    { method: 'tools/call', params: { name, arguments: name === 'get_order' ? { order_id: 'pp_' + '1'.repeat(24) } : {} } },
    door, { info() {} }, Date.now());
  assert.equal(call('list_recent_orders', 'ucp_mcp'), 'deny');
  assert.equal(call('list_recent_orders', 'mcp', { ...profile, pilot: false }), 'deny');
  assert.equal(call('list_recent_orders'), null);
  assert.equal(call('list_recent_orders'), 'throttle');
  assert.equal(call('get_order'), null);
});
