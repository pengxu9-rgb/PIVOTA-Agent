'use strict';

// Real signed /mcp requests, local issuer keys, in-process mocked search hops.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const request = require('supertest');
const bridge = require('../src/services/mcpPurchaseIdentity');
const base = 'http://127.0.0.1:39173';
const issuer = 'https://issuer.example';
const resource = 'https://commerce.example/mcp';
const agent = 'agent_0123456789abcdef';
const second = 'agent_1123456789abcdef';
const chat = 'mcpc_primary';
const other = 'mcpc_other';
const config = {
  MCP_PURCHASE_CLIENT_ID: chat, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-only-fixture',
  MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[other, second, 'OTHER']]), MCP_PURCHASE_AGENT_KEY_OTHER: 'secondary-fixture',
  MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: issuer, MCP_PURCHASE_RESOURCE: resource,
  MCP_CATALOG_OAUTH_CLIENT_IDS: [chat, other].join(','), RECALL_SERVE_AGENT_IDS: agent,
  MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'chatgpt', 'discovery', 120], [second, 'gemini', 'discovery', 120]]),
};
const grant = (client_id, changes) => ({
  iss: issuer, aud: resource, sub: 'buyer', jti: 'fixture', client_id, scope: 'pivota.discovery', token_type: 'access', ...changes,
});
let app, sign;
const upstream = { success: true, status: 'success', products: [{ product_id: 'sig_probe', title: 'Probe',
  merchant_id: 'm1', currency: 'USD', price: 10, destination_url: 'https://shop.example/p/tray' }] };

test.before(async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'local', alg: 'RS256' };
  sign = claims => new SignJWT(claims).setIssuedAt().setNotBefore('0s').setExpirationTime('5m')
    .setProtectedHeader({ alg: key.alg, kid: key.kid }).sign(privateKey);
  Object.assign(process.env, config, {
    NODE_ENV: 'test', MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource,
    MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: issuer, jwks: { keys: [key] }, algs: [key.alg] }]),
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: 'catalog-service-fixture',
    AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789',
    PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789', SELF_INVOKE_BASE: base,
    COMMERCE_READ_CACHE_ENABLED: '1', INVOKE_AUTH_BYPASS_IN_TEST: '0',
  });
  delete process.env.PUBLIC_READ_MCP_ENABLED;
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
  app = require('../src/server');
});
test.beforeEach(() => Object.assign(process.env, config));
test.afterEach(() => nock.cleanAll());
test.after(() => nock.enableNetConnect());

async function rpc(claims, query, headers = {}) {
  const result = await request(app).post('/mcp').set('Host', 'commerce.example')
    .set('Authorization', 'Bearer ' + await sign(claims)).set(headers)
    .send({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'search_catalog', arguments: { query, market: 'US' } } }).expect(200);
  const wire = result.body.result;
  assert.doesNotMatch(JSON.stringify(wire), /purchase-only-fixture|secondary-fixture|catalog-service-fixture/);
  return wire?.structuredContent || JSON.parse(wire?.content?.[0]?.text || '{}');
}

function searches() {
  return nock(base).persist().post('/agent/shop/v1/invoke')
    .matchHeader('x-api-key', 'catalog-service-fixture')
    .reply(function () {
      for (const name of ['x-pivota-purchase-oauth','x-agent-user-jwt','x-buyer-ref']) {
        assert.equal(this.req.headers[name], undefined);
      }
      return [200, upstream];
    });
}

test('one catalog can serve a listed host and an unenrolled host concurrently without crossing identities', async () => {
  searches();
  const [yes, no] = await Promise.all([rpc(grant(chat), 'tray'), rpc(grant(other), 'tray')]);
  assert.equal(yes.contract, 'pivota.search_results.v1', JSON.stringify(yes).slice(0, 300));
  assert.equal(no.contract, undefined);
  assert.equal(no.products[0].title, 'Probe');
  assert.equal(bridge.catalogAgentId(), null);
  process.env.RECALL_SERVE_AGENT_IDS = second;
  assert.equal((await rpc(grant(other, { scope: 'pivota.checkout' }), 'tray')).contract, 'pivota.search_results.v1');
  assert.equal((await rpc(grant(chat), 'tray')).contract, undefined);
});

test('no new output on an unregistered or disabled host, or with only one allowlist', async () => {
  searches();
  delete process.env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  assert.equal((await rpc(grant(chat), 'tray A')).products[0].title, 'Probe');
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = chat + '_wrong';
  assert.equal((await rpc(grant(chat), 'tray B')).contract, undefined);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = chat;
  delete process.env.RECALL_SERVE_AGENT_IDS;
  assert.equal((await rpc(grant(chat), 'tray C')).contract, undefined);
  process.env.RECALL_SERVE_AGENT_IDS = agent;
  process.env.MCP_AGENT_ROLLOUT_JSON = JSON.stringify([[agent, 'chatgpt', 'off', 60]]);
  assert.equal((await rpc(grant(chat), 'tray D')).error.code, 'OPERATION_NOT_ALLOWED');
});

test('verified hosted registration is a source selector only, never authority to pay', async () => {
  const { servedAgentIdOf } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const context = { door: 'mcp', outcome: { mode: 'oauth', claims: grant(chat) },
    session: { user_ref: 'buyer', identity_source: 'mcp_oauth', identity_diagnostics: { verified: true } },
    req: { body: { method: 'tools/call', params: { name: 'search_catalog' } }, headers: { authorization: 'Bearer fixture' } } };
  function check(c, expected) {
    return bridge.withPurchaseIdentity(c, session => {
      assert.equal(bridge.catalogAgentId(), expected);
      const source = { auth_mode: 'mcp_oauth', hostedAgentId: bridge.catalogAgentId };
      assert.equal(servedAgentIdOf(source), expected);
      assert.equal(servedAgentIdOf({ ...source, auth_degraded: true }), null);
      assert.equal(servedAgentIdOf({ ...source, agent_id: agent }), null);
      assert.equal(servedAgentIdOf({ ...source, hostedAgentId: agent }), null);
      assert.equal(bridge.recentOrdersAllowed(), false);
      assert.deepEqual(bridge.purchaseHeaders(() => assert.fail()), {});
      assert.equal(session.hosted_purchase, undefined);
    }, config);
  }
  check(context, agent);
  for (const patch of [{ sub: 'mcpguest_demo' }, { sub: ' mcpguest_demo ' }, { aud: 'other' }, { iss: 'other' }, { scope: 'unrelated' },
    { token_type: 'refresh' }, { client_id: 'unregistered' }, { jti: null }]) {
    check({ ...context, outcome: { mode: 'oauth', claims: grant(chat, patch) } }, null);
  }
  check({ ...context, req: { ...context.req, syntheticCaller: {} } }, null);
  check({ ...context, req: { ...context.req, headers: { ...context.req.headers, 'x-api-key': 'mixed' } } }, null);
  check({ ...context, door: 'ucp' }, null);
});

test('listed hosted search propagates a primary auth failure without fallback cards', async () => {
  nock(base).post('/agent/shop/v1/invoke').reply(401, { error: 'UNAUTHORIZED' });
  const result = await rpc(grant(chat), 'denial case');
  assert.equal(result.error?.code, 'CATALOG_ACCESS_DENIED');
  assert.equal(result.contract, undefined);
  assert.equal(result.results, undefined);
});
