'use strict';

// Real signed native MCP requests. Stub the two search sources independently
// so no Shopify credential, seller request or external issuer is required.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');
const identity = require('../src/services/mcpPurchaseIdentity');

test('Shopify Global Catalog requires both a listed agent and explicit hosted OAuth enrollment on each search', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const issuer = 'https://issuer.example';
  const resource = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef';
  const client = 'mcpc_catalog_host';
  const held = holdLoopbackPort();
  t.after(() => held.server.close());
  const invoke = 'http://127.0.0.1:' + held.port;
  const original = process.env;
  process.env = {
    ...original, NODE_ENV: 'test', AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
    CONFIRMATION_SECRET: 'confirmation-fixture-0123456789', PAYMENT_WEBHOOK_SECRET: 'webhook-fixture-0123456789',
    INVOKE_AUTH_BYPASS_IN_TEST: '0', COMMERCE_READ_CACHE_ENABLED: '1', COMMERCE_READ_CACHE_TTL_MS: '300000', SELF_INVOKE_BASE: invoke,
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: 'catalog-service-fixture',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource, MCP_OAUTH_AUTHORIZATION_SERVERS: issuer,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: issuer, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: issuer, MCP_PURCHASE_RESOURCE: resource,
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, agent, 'HOST']]), MCP_PURCHASE_AGENT_KEY_HOST: 'purchase-fixture',
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[agent, 'gemini', 'discovery', 60]]),
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
  };
  for (const setting of ['PUBLIC_READ_MCP_ENABLED', 'RECALL_SERVE_AGENT_IDS', 'MCP_CATALOG_OAUTH_CLIENT_IDS',
    'MCP_FEDERATED_DISCOVERY_AGENT_IDS', 'SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS',
    'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID',
    'MCP_CATALOG_OAUTH_TESTERS_ONLY', 'MCP_CATALOG_TESTERS_JSON', 'MCP_PILOT_BUYERS_JSON', 'MCP_PURCHASE_CLIENT_ID', 'MCP_PURCHASE_AGENT_ID', 'MCP_PURCHASE_AGENT_KEY', 'SHOPIFY_GLOBAL_CATALOG_LANE', 'SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH']) {
    delete process.env[setting];
  }
  nock.disableNetConnect();
  let server;
  t.after(() => {
    server?.close();
    resetDefaultGlobalCatalogServe();
    nock.cleanAll();
    nock.enableNetConnect();
    process.env = original;
  });
  const calls = [];
  let beforeReturn;
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({
    shadowOff: () => true,
    async search(args) {
      calls.push(args);
      beforeReturn?.();
      const singapore = args.market === 'SG';
      return [{ id: 'gid://shopify/p/example', title: singapore ? args.query : 'Catalog item', variants: [{
        id: 'gid://shopify/ProductVariant/42?shcgid=fixture&shclid=click',
        url: 'https://store.example/products/tray', seller: { domain: 'store.example' },
        title: 'Tray', price: { amount: 2500, currency: singapore ? 'SGD' : 'USD' }, availability: { available: true },
      }] }];
    },
  });
  const primary = nock(invoke).post('/agent/shop/v1/invoke')
    .matchHeader('x-api-key', 'catalog-service-fixture').reply(200, {
      success: true, status: 'success', products: [{ product_id: 'sig_probe', merchant_id: 'm1',
        title: 'Base item', price: 10, currency: 'USD', destination_url: 'https://base.example/p/tray' }],
    });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const token = await new SignJWT({ iss: issuer, aud: resource, sub: 'fixture_buyer', jti: 'fixture',
    client_id: client, scope: 'pivota.discovery', token_type: 'access' })
    .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
    .setExpirationTime('5m').sign(privateKey);
  async function checkSearchListing(expected, bearer = token) {
    const before = calls.length;
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
      .set('Authorization', 'Bearer ' + bearer).send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).expect(200);
    const tools = response.body.result.tools;
    const search = tools.find(tool => tool.name === 'search_catalog');
    assert.equal(search.description.includes('shopify_catalog_results'), expected,
      'hosted Shopify guidance must match search access even without federation');
    for (const field of ['store_domain', 'brand']) assert.equal(search.inputSchema.properties[field], undefined);
    assert.ok(!tools.some(tool => ['start_purchase', 'prepare_purchase', 'list_recent_orders'].includes(tool.name)));
    assert.equal(calls.length, before, 'listing never calls a catalog provider');
    assert.equal(identity.catalogAgentId(), null);
    return search.inputSchema;
  }
  async function search(expected) {
    await checkSearchListing(expected && !!process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS);
    const before = calls.length;
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
      .set('Authorization', 'Bearer ' + token).send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'search_catalog', arguments: { query: 'garden tray', market: 'US' } } }).expect(200);
    const result = response.body.result;
    assert.notEqual(result?.isError, true);
    const value = result.structuredContent || JSON.parse(result.content[0].text);
    assert.deepEqual(value.products.map(p => p.title), ['Base item']);
    assert.equal(calls.length - before, expected ? 1 : 0);
    if (expected) {
      assert.equal(value.shopify_catalog_results.length, 1);
      assert.equal(value.shopify_catalog_results[0].source, 'shopify_global_catalog');
      assert.match(value.shopify_catalog_note, /not a quote/);
      assert.equal(calls[before].query, 'garden tray');
      assert.doesNotMatch(JSON.stringify(calls[before]), /fixture_buyer|purchase-fixture|catalog-service-fixture|Bearer/);
    } else {
      assert.equal(value.shopify_catalog_results, undefined);
      assert.equal(value.shopify_catalog_note, undefined);
    }
    assert.equal(identity.catalogAgentId(), null);
  }

  // The same OAuth token and query exercise the shared primary cache. Only
  // the separately enrolled host receives supplemental content.
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client + '_other';
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  await search(true);
  // Named testers only: the same signed-in person, client and agent, now with and without a current grant.
  const now = Math.floor(Date.now() / 1000);
  const hash = (...parts) => require('node:crypto').createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const digest = (...who) => hash('search-v1', ...who);
  const mine = digest(agent, issuer, client, 'fixture_buyer');
  // A purchase pilot is no search tester, in either list.
  const buyer = [hash('buyer-v1', agent, issuer, client, 'fixture_buyer'), now - 60, now + 60, true];
  process.env.MCP_PILOT_BUYERS_JSON = JSON.stringify([buyer]);
  const grants = rows => { process.env.MCP_CATALOG_TESTERS_JSON = typeof rows === 'string' ? rows : JSON.stringify(rows); };
  for (const value of ['1', 'on']) {
    process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = value;
    await search(false);
  }
  for (const refused of [[[digest(agent, issuer, client, 'somebody_else'), now - 60, now + 60, true]],
    [[digest('agent_1123456789abcdef', issuer, client, 'fixture_buyer'), now - 60, now + 60, true]],
    [[mine, now - 120, now - 60, true]], [[mine, now - 60, now + 60, false]], [buyer], 'not json']) {
    grants(refused);
    await search(false);
  }
  grants([[mine, now - 60, now + 60, true]]);
  await search(true);
  // Our own search runs out of time: with the switch the tester gets Shopify's products, anybody else the error.
  const askTimedOut = async () => {
    const timedOut = nock(invoke).post('/agent/shop/v1/invoke').reply(504, { success: false, error: 'CATALOG_SEARCH_TIMEOUT', retriable: true });
    const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example').set('Authorization', 'Bearer ' + token)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { query: 'garden hose', market: 'US' } } }).expect(200);
    timedOut.done();
    return JSON.parse(response.body.result.content[0].text);
  };
  assert.equal((await askTimedOut()).error.code, 'CATALOG_SEARCH_TIMEOUT');
  process.env.SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH = '1';
  const beside = await askTimedOut();
  assert.equal(beside.shopify_catalog_results.length, 1);
  assert.deepEqual([beside.products, beside.retriable, beside.metadata.partial], [[], true, true]);
  grants([[digest(agent, issuer, client, 'somebody_else'), now - 60, now + 60, true]]);
  const [callsBefore, refused] = [calls.length, await askTimedOut()];
  assert.equal(refused.error.code, 'CATALOG_SEARCH_TIMEOUT');
  assert.equal(calls.length, callsBefore, 'nobody else causes a request to Shopify');
  delete process.env.SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH;
  delete process.env.MCP_CATALOG_TESTERS_JSON;
  for (const value of ['0', '']) {
    process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = value;
    await search(true);
  }
  delete process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY;
  delete process.env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  await search(false);
  process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
  delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
  await search(false);
  // A hosted-only pilot leaves the direct list alone. No entitlement based on
  // the agent name or the OAuth client alone, even on a cached primary hit.
  process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = 'agent_000000000001';
  process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS = agent;
  grants([[mine, now - 60, now + 60, true]]);
  await search(false);
  process.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '1';
  await search(true);
  beforeReturn = () => grants([[mine, now - 60, now + 60, false]]);
  process.env.SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH = '1';
  const suppressed = await askTimedOut();
  assert.equal(suppressed.error.code, 'CATALOG_SEARCH_TIMEOUT');
  beforeReturn = undefined;
  await search(false);
  grants([[mine, now - 60, now + 60, true]]);
  const second = await new SignJWT({ iss: issuer, aud: resource, sub: 'another_buyer', jti: 'other',
    client_id: client, scope: 'pivota.discovery', token_type: 'access' })
    .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
    .setExpirationTime('5m').sign(privateKey);
  await t.test('Singapore alternatives are optional and visible only to the granted hosted account', async t => {
    const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID';
    const field = 'shopify_sg_alternatives';
    t.after(() => { delete process.env[flag]; });
    assert.equal((await checkSearchListing(true)).properties[field], undefined);
    process.env[flag] = 'agent_1123456789abcdef';
    assert.equal((await checkSearchListing(true)).properties[field], undefined);
    process.env[flag] = agent;
    const listed = await checkSearchListing(true);
    assert.equal(listed.properties[field]?.type, 'boolean');
    assert.deepEqual(listed.properties[field].enum, [true]);
    assert.ok(!listed.required?.includes(field));
    assert.equal((await checkSearchListing(false, second)).properties[field], undefined);

    const ask = async (bearer, args) => {
      const response = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
        .set('Authorization', 'Bearer ' + bearer).send({ jsonrpc: '2.0', id: 6, method: 'tools/call',
          params: { name: 'search_catalog', arguments: args } }).expect(200);
      return response.body.result;
    };
    const optedIn = { query: 'silicone ice cube tray', market: 'SG', [field]: true };
    const before = calls.length;
    const requests = [];
    const sgPrimary = nock(invoke).post('/agent/shop/v1/invoke')
      .matchHeader('x-api-key', 'catalog-service-fixture').twice().reply(200, (_uri, body) => {
        requests.push(body);
        return { success: true, status: 'success', products: [], total: 0 };
      });
    for (const [bearer, args] of [
      [second, optedIn], [token, { ...optedIn, [field]: 'true' }],
      [token, { ...optedIn, [field]: false }], [token, { ...optedIn, market: 'US' }],
    ]) {
      const rejected = await ask(bearer, args);
      assert.equal(rejected.isError, true);
      assert.equal(JSON.parse(rejected.content[0].text).error.code, 'INVALID_ARGUMENTS');
    }
    assert.equal(calls.length, before, 'rejected requests never reach Shopify');
    assert.equal(requests.length, 0, 'rejected requests never reach primary search');

    const ordinary = { query: 'wooden serving tray', market: 'SG' };
    const notes = [];
    for (const [index, args] of [optedIn, ordinary].entries()) {
      const result = await ask(token, args);
      assert.notEqual(result.isError, true);
      assert.equal(calls.length, before + index + 1);
      const call = calls[before + index];
      assert.deepEqual([call.query, call.market, call.currency], [args.query, 'SG', 'SGD']);
      assert.equal(call.sgAlternatives, index === 0 ? true : undefined);
      assert.equal(requests[index].operation, 'find_products_multi');
      assert.deepEqual(requests[index].payload.search, { query: args.query, market: 'SG' });
      assert.doesNotMatch(JSON.stringify(requests[index]), /shopify_sg_alternatives|sgAlternatives/);
      const value = JSON.parse(result.content[0].text);
      assert.deepEqual(value.products, []);
      assert.equal(value.shopify_catalog_results.length, 1);
      const [item] = value.shopify_catalog_results;
      assert.equal(item.source, 'shopify_global_catalog');
      assert.equal(item.title, args.query);
      assert.deepEqual(item.catalog_variants[0].catalog_list_price, { amount_minor: 2500, currency: 'SGD' });
      notes.push(value.shopify_catalog_note);
    }
    assert.match(notes[0], /Singapore merchant-origin filter/i);
    assert.match(notes[0], /shipping origin is unverified/i);
    assert.match(notes[0], /SGD price/);
    assert.match(notes[1], /not a quote/);
    assert.doesNotMatch(notes[1], /Singapore|\bSG\b|alternative/i);
    sgPrimary.done();
    delete process.env[flag];
    assert.equal((await checkSearchListing(true)).properties[field], undefined);
  });
  const empty = nock(invoke).persist().post('/agent/shop/v1/invoke')
    .reply(200, { success: true, status: 'success', products: [], total: 0 });
  const run = async bearer => {
    const r = await requestTo(server).post('/mcp').set('Host', 'commerce.example')
      .set('Authorization', 'Bearer ' + bearer).send({ jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'search_catalog', arguments: { query: 'ceramic coffee mug', market: 'US', page_size: 5 } } }).expect(200);
    assert.notEqual(r.body.result.isError, true);
    return JSON.parse(r.body.result.content[0].text);
  };
  const n = calls.length;
  const [allowed, control] = await Promise.all([run(token), run(second)]);
  assert.equal(calls.length, n + 1);
  assert.deepEqual([allowed.products, allowed.shopify_catalog_results.length, allowed.empty_reason], [[], 1, undefined]);
  assert.deepEqual([control.products, control.shopify_catalog_results], [[], undefined]);
  for (const change of [
    () => grants([[mine, now - 120, now - 90, true]]),
    () => { process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client + 'x'; },
    () => { delete process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS; },
  ]) {
    process.env.MCP_CATALOG_OAUTH_CLIENT_IDS = client;
    process.env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS = agent;
    grants([[mine, now - 60, now + 60, true]]);
    const before = calls.length;
    beforeReturn = change;
    assert.equal((await run(token)).shopify_catalog_results, undefined);
    assert.equal(calls.length, before + 1);
    beforeReturn = undefined;
    assert.equal((await run(token)).shopify_catalog_results, undefined);
    assert.equal(calls.length, before + 1, 'no new search after withdrawal');
  }
  empty.done();
  primary.done();
});
