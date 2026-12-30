'use strict';

// Exercise signed MCP calls with the real catalog adapter.
// The issuer, buyer, primary response and Shopify transport are local fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeFor } = require('./_support/hostedRankScope.cjs');
const { createHash, randomBytes } = require('node:crypto');
const nock = require('nock');
const { requestTo, serverFor, holdLoopbackPort } = require('./_support/loopbackServer.cjs');

test('Discovery ranking is private to one signed shopper and preserves the query in four languages', async t => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { defaultGlobalCatalogServe, resetDefaultGlobalCatalogServe } =
    await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  const iss = 'https://issuer.example', aud = 'https://commerce.example/mcp';
  const agent = 'agent_0123456789abcdef', client = 'mcpc_catalog_host', tester = 'fixture_tester';
  const accuracy = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID';
  const digest = createHash('sha256').update(JSON.stringify(['search-v1', agent, iss, client, tester])).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const grant = (end = now + 3600) => JSON.stringify([[digest, now - 120, end, true]]);
  const approved = scopeFor(grant());
  const scopeDigest = JSON.parse(approved)[0][0];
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
    PIVOTA_API_BASE: 'https://backend.example', PIVOTA_API_KEY: key, COMMERCE_READ_CACHE_ENABLED: '0',
    MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: aud, MCP_OAUTH_AUTHORIZATION_SERVERS: iss,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss, jwks: { keys: [jwk] }, algs: ['RS256'] }]),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_ISSUER: iss, MCP_PURCHASE_RESOURCE: aud,
    MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent, MCP_PURCHASE_AGENT_KEY: 'purchase-fixture',
    MCP_CATALOG_OAUTH_CLIENT_IDS: client, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', MCP_CATALOG_TESTERS_JSON: grant(),
    SHOPIFY_HOSTED_TRIAL_SCOPE_JSON: approved,
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, [accuracy]: agent, SEARCH_BUDGET_REQUIRE_MARKER: '1',
  };
  nock.disableNetConnect();
  const requests = [];

  function row(n, title, choice) {
    return {
      id: 'gid://shopify/Product/' + n, title,
      variants: [{
        id: 'gid://shopify/ProductVariant/' + n, title: choice, seller: { domain: 'store.example' },
        url: 'https://store.example/products/item-' + n + '?variant=' + n,
        price: { amount: 2100, currency: 'USD' }, availability: { available: true },
      }],
    };
  }
  let catalog;
  const shopify = createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/.well-known/ucp-agent',
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body).params);
      return { status: 200, json: async () => ({ result: { structuredContent: {
        ucp: { status: 'success' }, products: catalog,
      } } }) };
    },
  });
  resetDefaultGlobalCatalogServe();
  defaultGlobalCatalogServe({ search: args => shopify.search(args) });
  server = serverFor(require('../src/server'));
  nock.enableNetConnect('127.0.0.1:' + server.address().port);
  const auth = async sub => {
    const token = await new SignJWT({ iss, aud, sub, scope: 'pivota.checkout pivota.account',
      client_id: client, jti: 'fixture', token_type: 'access' })
      .setProtectedHeader({ alg: jwk.alg, kid: jwk.kid }).setIssuedAt().setNotBefore('0s')
      .setExpirationTime('5m').sign(privateKey);
    return { Authorization: 'Bearer ' + token };
  };
  const mine = await auth(tester), other = await auth('other_account'), direct = { 'X-Agent-API-Key': key };
  const privateData = /fixture_tester|other_account|purchase-fixture|issuer\.example|Bearer |ak_live_|agent_0123456789abcdef|mcpc_catalog_host|HOSTED_(?:KOREAN|CHINESE|JAPANESE)/i;
  const post = (headers, body) => requestTo(server).post('/mcp').set('Host', 'commerce.example').set(headers)
    .send({ jsonrpc: '2.0', id: 1, ...body }).expect(200);

  async function search(headers, query, { count = 1, withdraw } = {}) {
    const input = { query, market: 'US', page: 1, page_size: 5 };
    const before = requests.length;
    const primary = nock(invoke).post('/agent/shop/v1/invoke').matchHeader('x-api-key', key)
      .reply(200, (_uri, body) => {
        assert.deepEqual(body.payload.search, input);
        assert.doesNotMatch(JSON.stringify(body.payload), privateData);
        assert.ok(!JSON.stringify(body.payload).includes(scopeDigest));
        withdraw?.();
        return { success: true, status: 'success', products: [], total: 0 };
      });
    const response = await post(headers, { method: 'tools/call', params: { name: 'search_catalog', arguments: input } });
    primary.done();
    const result = response.body.result;
    assert.notEqual(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), privateData);
    assert.ok(!JSON.stringify(result).includes(digest));
    assert.ok(!JSON.stringify(result).includes(scopeDigest));
    assert.equal(requests.length - before, count);
    if (count) {
      const call = requests[before];
      assert.equal(call.name, 'search_catalog');
      assert.equal(call.arguments.catalog.query, query);
      assert.deepEqual(call.arguments.catalog.context, { address_country: 'US', currency: 'USD' });
      assert.doesNotMatch(JSON.stringify(call), privateData);
      assert.ok(!JSON.stringify(call).includes(scopeDigest));
    }
    return JSON.parse(result.content[0].text);
  }

  // Activation invariant for a trial bound to the ORIGINAL enrollment.
  // A later, independently authorized search enrollment must not inherit the ranking grant.
  const moved = [];
  const replacement = createHash('sha256')
    .update(JSON.stringify(['search-v1', agent, iss, client, 'other_account'])).digest('hex');
  const rank = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK';
  const discovery = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_DISCOVERY_RANK';
  // Each request has its own observation time. All other fields must stay identical.
  const listings = value => value.shopify_catalog_results.map(({ observed_at, ...row }) => row);
  const lead = /Compare shopify_catalog_results row 1 first/;
  for (const [query, part, whole] of [
    ['coffee mug', 'Coffee mug stand', 'Coffee mug'],
    ['白色陶瓷茶壶', '白色陶瓷茶壶盖', '白色 陶瓷 茶壶'],
    ['ガラス製の花瓶', 'ガラス製の花瓶用スタンド', 'ガラス製の 花瓶'],
    ['파란색 유리 물병', '파란색 유리 물병 뚜껑', '파란색 유리 물병 600ml'],
  ]) {
    catalog = [row(1, part, 'Default Title'), row(2, whole, 'Default Title')];
    process.env[rank] = '1';
    delete process.env[discovery];
    const original = await search(mine, query);
    assert.deepEqual(original.products, []);
    assert.deepEqual(original.shopify_catalog_results.map(item => item.title), [part, whole], query);
    assert.doesNotMatch(original.shopify_catalog_note || '', lead);
    process.env[discovery] = '1';
    const ranked = await search(mine, query);
    assert.match(ranked.shopify_catalog_note || '', lead, query);
    assert.deepEqual(listings(ranked), listings(original).reverse(), query);
    assert.ok(ranked.shopify_catalog_results.every(item => item.matched_shopify_variant_id === undefined));
    for (const headers of [other, direct]) {
      const outside = await search(headers, query, { count: 0 });
      assert.equal(outside.shopify_catalog_results, undefined);
      assert.doesNotMatch(outside.shopify_catalog_note || '', lead);
    }
    for (const [label, newDigest, credentials] of [
      ['replacement', replacement, other], ['renewal', digest, mine],
    ]) {
      process.env.MCP_CATALOG_TESTERS_JSON = JSON.stringify([[newDigest, now - 60, now + 4200, true]]);
      const changed = await search(credentials, query);
      if (lead.test(changed.shopify_catalog_note || '') ||
          JSON.stringify(listings(changed)) !== JSON.stringify(listings(original))) moved.push(label);
      process.env.MCP_CATALOG_TESTERS_JSON = grant();
    }
    const rotated = await search(mine, query, {
      withdraw() {
        process.env.MCP_CATALOG_TESTERS_JSON = grant(now + 4200);
        process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON = scopeFor(grant(now + 4200));
      },
    });
    assert.deepEqual(listings(rotated), listings(original));
    assert.doesNotMatch(rotated.shopify_catalog_note || '', lead);
    process.env.MCP_CATALOG_TESTERS_JSON = grant();
    delete process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON;
    const late = await search(mine, query, {
      withdraw() { process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON = approved; },
    });
    assert.deepEqual(listings(late), listings(original));
    assert.doesNotMatch(late.shopify_catalog_note || '', lead);
    // Check the in-flight response when the flag or entitlement is removed.
    const disabled = await search(mine, query, { withdraw() { delete process.env[rank]; } });
    assert.deepEqual(listings(disabled), listings(original));
    process.env[rank] = '1';
    const expired = await search(mine, query, {
      withdraw() { process.env.MCP_CATALOG_TESTERS_JSON = grant(now - 20); },
    });
    assert.equal(expired.shopify_catalog_results, undefined);
    assert.doesNotMatch(expired.shopify_catalog_note || '', lead);
    process.env.MCP_CATALOG_TESTERS_JSON = grant();
  }
  assert.deepEqual(moved, [], 'The original ranking approval should not transfer to another grant');

  // The schema and answer experiments must stay independent and bound to
  // the signed tester. A tools/list lookup cannot trigger a provider call.
  const guide = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_QUERY_GUIDE';
  const answer = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ANSWER_RANK';
  const wording = async headers => {
    const before = requests.length;
    const response = await post(headers, { method: 'tools/list' });
    const tool = response.body.result.tools.find(t => t.name === 'search_catalog');
    assert.equal(requests.length, before);
    assert.doesNotMatch(JSON.stringify(tool), privateData);
    assert.ok(!JSON.stringify(tool).includes(scopeDigest));
    return tool.inputSchema.properties.query.description || '';
  };
  for (const flag of [guide, answer]) {
    assert.ok(require('../src/config/sandbox').LIVE_READ_FLAGS.some(e => e.name === flag));
  }
  const languages = ['KOREAN', 'CHINESE', 'JAPANESE'].map(l => 'SHOPIFY_GLOBAL_CATALOG_HOSTED_' + l);
  for (const flag of languages) process.env[flag] = '1';
  const originalWording = await wording(mine);
  const trial = /For known US delivery, set market=US\..*mixed-script/;
  assert.doesNotMatch(originalWording, trial);
  process.env[guide] = '1';
  const revised = await wording(mine);
  assert.match(revised, trial);
  assert.ok(revised.length <= 1024);
  assert.doesNotMatch(await wording(other), trial);
  assert.doesNotMatch(await wording(direct), trial);
  for (const flag of [...languages, rank, 'SHOPIFY_HOSTED_TRIAL_SCOPE_JSON']) {
    const prev = process.env[flag];
    delete process.env[flag];
    assert.doesNotMatch(await wording(mine), trial);
    process.env[flag] = prev;
  }
  process.env.MCP_CATALOG_TESTERS_JSON = grant(now + 4200);
  assert.doesNotMatch(await wording(mine), trial);
  process.env.MCP_CATALOG_TESTERS_JSON = grant();
  delete process.env[guide];
  assert.equal(await wording(mine), originalWording);

  const input = '무향 핸드크림';
  const compareRows = /Review these rows/;
  catalog = ['Lavender hand cream', 'Fragrance-free hand cream'].map((title, i) =>
    ({ ...row(i + 1, title, 'Default Title'), variant_count: 1 }));
  const noHint = await search(mine, input);
  assert.doesNotMatch(noHint.shopify_catalog_note || '', compareRows);
  process.env[answer] = '1';
  assert.equal(await wording(mine), originalWording);
  const compared = await search(mine, input);
  assert.match(compared.shopify_catalog_note, compareRows);
  assert.deepEqual(listings(compared), listings(noHint));
  assert.deepEqual(compared.products, noHint.products);
  for (const headers of [other, direct]) {
    const out = await search(headers, input, { count: 0 });
    assert.doesNotMatch(out.shopify_catalog_note || '', compareRows);
  }
  const withdrawn = await search(mine, input, { withdraw() { delete process.env[answer]; } });
  assert.equal(withdrawn.shopify_catalog_note, noHint.shopify_catalog_note);
  const lateTrial = await search(mine, input, { withdraw() { process.env[answer] = '1'; } });
  assert.equal(lateTrial.shopify_catalog_note, noHint.shopify_catalog_note);
  const replaced = await search(mine, input, { withdraw() {
    process.env.MCP_CATALOG_TESTERS_JSON = grant(now + 4200);
    process.env.SHOPIFY_HOSTED_TRIAL_SCOPE_JSON = scopeFor(grant(now + 4200));
  } });
  assert.doesNotMatch(replaced.shopify_catalog_note || '', compareRows);

});
