'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { projectPurchaseView } = require('../src/agenpas/view');
const { access, admit } = require('../src/services/mcpPlatformPolicy');

test('expired, revoked, mixed and malformed grants cannot promote a buyer', () => {
  const outcome = { mode: 'oauth', claims: { iss: 'https://issuer.example', client_id: 'client', sub: 'abc', scope: 'pivota.checkout' } };
  const key = createHash('sha256').update(JSON.stringify(['buyer-v1', 'agent', 'https://issuer.example', 'client', 'abc'])).digest('hex');
  const env = { MCP_PURCHASE_CLIENT_ID: 'client', MCP_PURCHASE_AGENT_ID: 'agent',
    MCP_PILOT_BUYERS_JSON: JSON.stringify([[key, 100, true]]) };
  assert.equal(access(outcome, env, 0).pilot, false);
  env.MCP_AGENT_ROLLOUT_JSON = '[["agent","claude","pilot",1]]';
  assert.equal(access(outcome, env, 0).pilot, true);
  assert.equal(access(outcome, env, 100000).pilot, false);
  outcome.claims.scope += ' pivota.discovery';
  assert.equal(access(outcome, env, 0).pilot, false);
  outcome.claims.scope = 'pivota.checkout';
  for (const data of [null, 'broken', [[key, 100, false]], [[key, 100, true], [key, 100, true]]]) {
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
    MCP_PILOT_BUYERS_JSON: JSON.stringify([[digest, 2147483647, true]]) };
  assert.equal(partnerAccess('a', session, env).pilot, true);
  assert.equal(partnerAccess('b', session, env).pilot, false);
  assert.equal(partnerAccess('a', { claims: session.claims }, env).pilot, false);
  assert.equal(partnerAccess('a', null, env).pilot, false);
});

test('reviewers have an expiring discovery-only registration', () => {
  const claims = { iss: 'https://example.com', client_id: 'r', sub: 'review', scope: 'pivota.discovery' };
  const digest = createHash('sha256').update(JSON.stringify(['review-v1','a',claims.iss,'r','review'])).digest('hex');
  const env = { MCP_PURCHASE_CLIENT_ID: 'r', MCP_PURCHASE_AGENT_ID: 'a',
    MCP_AGENT_ROLLOUT_JSON: '[["a","claude","review",30]]', MCP_REVIEWERS_JSON: JSON.stringify([[digest, 7, true]]) };
  const config = ms => access({mode:'oauth', claims}, env, ms);
  assert.equal(config(1).mode, 'review');
  assert.equal(config(1).pilot, false);
  assert.equal(config(7000).mode, 'off');
  claims.scope = 'pivota.checkout';
  assert.equal(config(1).mode, 'off');
});
