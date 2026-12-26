'use strict';

// Signed requests through the legacy native registration. Both catalogs and
// the issuer are local fixtures. Buyer credentials must never reach Shopify.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('paired search scopes stay with the legacy client even if a second client names the same agent', () => {
  // Exercise the scope guard directly. The binding registry independently rejects duplicate agents.
  const { hostedSearchScope } = require('../src/services/mcpPurchaseIdentity');
  const agent = 'agent_0123456789abcdef', legacy = 'mcpc_catalog_host', second = 'mcpc_another_host';
  const env = {
    MCP_PURCHASE_CLIENT_ID: legacy, MCP_PURCHASE_AGENT_ID: agent,
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[second, agent, 'SECOND']]),
    MCP_CATALOG_OAUTH_CLIENT_IDS: [legacy, second].join(','), MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
  };
  for (const scope of ['pivota.checkout pivota.account', 'pivota.account pivota.checkout']) {
    assert.equal(hostedSearchScope(scope, legacy, env), true);
    assert.equal(hostedSearchScope(scope, second, env), false);
  }
});

test('spacing in the legacy configuration cannot hide an overlapping catalog source', () => {
  const { hostedSearchScope } = require('../src/services/mcpPurchaseIdentity');
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host';
  const env = {
    MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: ' ' + agent + ' ',
    MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', RECALL_SERVE_AGENT_IDS: agent,
  };
  for (const hosted of [env.MCP_PURCHASE_AGENT_ID, agent]) {
    assert.equal(hostedSearchScope('pivota.checkout pivota.account', client,
      { ...env, SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: hosted }), false);
  }
});

test('listing another hosted agent leaves an existing reviewer’s search access unchanged', () => {
  const identity = require('../src/services/mcpPurchaseIdentity');
  const agent = 'agent_0123456789abcdef', client = 'mcpc_reviewer', sub = 'reviewer';
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const now = Math.floor(Date.now() / 1000);
  const grant = prefix => JSON.stringify([[createHash('sha256')
    .update(JSON.stringify([prefix, agent, iss, client, sub])).digest('hex'), now - 60, now + 3600, true]]);
  const env = {
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: aud, MCP_PURCHASE_OAUTH_ENABLED: '1',
    MCP_PURCHASE_ISSUER: iss, MCP_PURCHASE_RESOURCE: aud, MCP_PURCHASE_CLIENT_ID: client,
    MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-fixture',
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'chatgpt', 'review', 60]]),
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    MCP_CATALOG_TESTERS_JSON: grant('search-v1'), MCP_REVIEWERS_JSON: grant('review-v1'),
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
  };
  const context = {
    door: 'mcp', session: { user_ref: sub, identity_source: 'mcp_oauth', identity_diagnostics: { verified: true } },
    req: { headers: { authorization: 'Bearer fixture' }, body: { method: 'tools/call', params: { name: 'search_catalog' } } },
    outcome: { mode: 'oauth', claims: { client_id: client, iss, aud, sub, scope: 'pivota.discovery',
      token_type: 'access', jti: 'fixture' } },
  };
  const resolve = () => identity.withPurchaseIdentity(context, identity.catalogAgentId, env);
  assert.equal(resolve(), agent);
  env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS = 'agent_aaaaaaaa';
  assert.equal(resolve(), agent);
  delete env.MCP_CATALOG_TESTERS_JSON;
  assert.equal(resolve(), null);
});

test('hosted search accepts checkout plus account in either order only for an enrolled tester', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const digest = createHash('sha256').update(JSON.stringify(['search-v1', agent, iss, client, tester])).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const held = holdLoopbackPort();
  const invoke = 'http://127.0.0.1:' + held.port;
  const key = 'ak_live_' + randomBytes(32).toString('hex');
  const original = process.env;
  let server;
  t.after(() => {
    server?.close();
    held.server.close();
    resetDefaultGlobalCatalogServe();
    nock.cleanAll();
    nock.enableNetConnect();
    process.env = original;
  });
  process.env = {
    NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', SELF_INVOKE_BASE: invoke, AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: agent,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: key, COMMERCE_READ_CACHE_ENABLED: '1',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: aud, MCP_OAUTH_AUTHORIZATION_SERVERS: iss,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: iss, MCP_PURCHASE_RESOURCE: aud,
    MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-fixture',
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    MCP_CATALOG_TESTERS_JSON: JSON.stringify([[digest, now - 60, now + 3600, true]]),
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: 'agent_aaaa1111',
  };
  nock.disableNetConnect();
  const primary = nock(invoke).persist().post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
    .reply(200, { status: 'success', success: true, products: [], total: 0 });
  const calls = [];
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    async search(args) {
      calls.push(args);
      return [{ id: 'gid://shopify/p/mug', title: 'Coffee mug', variants: [{
        id: 'gid://shopify/ProductVariant/42?shcgid=fixture&shclid=click',
        url: 'https://store.example/products/mug', seller: { domain: 'store.example' },
        title: 'Mug', price: { amount: 2500, currency: 'USD' }, availability: { available: true },
      }] }];
    },
  });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async (scope, sub = tester) => {
    const token = await new SignJWT({ iss, aud, scope, sub, client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };
  async function check(headers, allowed) {
    const before = calls.length;
    const post = body => requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
      .send({ jsonrpc: '2.0', id: 1, ...body }).expect(200);
    const list = await post({ method: 'tools/list' });
    const tool = list.body.result.tools.find(item => item.name === 'search_catalog');
    assert.equal(tool.description.includes('shopify_catalog_results'), allowed);
    assert.equal(tool.inputSchema.properties.store_domain, undefined);
    assert.equal(tool.inputSchema.properties.brand, undefined);
    assert.equal(calls.length, before);
    const result = await post({ method: 'tools/call', params: {
      name: 'search_catalog', arguments: { query: 'ceramic coffee mug', market: 'US', page_size: 5 },
    } });
    const answer = JSON.parse(result.body.result.content[0].text);
    assert.deepEqual(answer.products, []);
    assert.equal(calls.length - before, Number(allowed));
    assert.equal(answer.shopify_catalog_results?.length ?? 0, Number(allowed));
    if (allowed) assert.equal(answer.empty_reason, undefined);
    return list.body.result.tools.map(item => item.name);
  }

  const combined = 'pivota.checkout pivota.account';
  const first = await auth(combined);
  const inventory = await check(await auth(combined, 'other_account'), false);
  assert.deepEqual(await check(first, true), inventory);
  assert.deepEqual(await check(await auth('pivota.account pivota.checkout'), true), inventory);
  await check({ 'X-Agent-API-Key': key }, false); // Direct channel, same authenticated agent.
  for (const scope of ['pivota.account', 'pivota.checkout pivota.discovery', 'pivota.checkout unknown',
    'pivota.account pivota.discovery', 'pivota.checkout pivota.checkout', 'pivota.account pivota.account',
    combined + ' pivota.account', combined + ' pivota.discovery', combined + ' unknown']) {
    await check(await auth(scope), false);
  }
  for (const name of ['SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS', 'SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS',
    'MCP_FEDERATED_DISCOVERY_AGENT_IDS', 'RECALL_SERVE_AGENT_IDS']) {
    const previous = process.env[name];
    process.env[name] = 'agent_aaaa1111, ' + agent;
    assert.deepEqual(await check(first, false), inventory);
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
  process.env.MCP_CATALOG_TESTERS_JSON = JSON.stringify([[digest, now - 60, now + 3600, false]]);
  assert.deepEqual(await check(first, false), inventory);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(calls), /fixture|pivota\.account|pivota\.checkout|Bearer|ak_live_/);
  primary.done();
});
